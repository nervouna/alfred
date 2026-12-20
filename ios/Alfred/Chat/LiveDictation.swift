import AlfredAppCore
import AVFoundation
import Speech

/// Dictation on the phone: the microphone through `AVAudioEngine` into one `SpeechAnalyzer` with a `SpeechTranscriber`
/// per locale, all on the same audio, whose models run on the device. No audio is written anywhere or sent anywhere.
@MainActor
struct LiveDictation: DictationSystem {
    func availability(for locale: Locale) async -> DictationAvailability {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-AlfredTestComposerLayout") {
            return .supported(locale, installed: true)
        }
        #endif
        guard SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
            return .unsupported
        }
        let wanted = supported.identifier(.bcp47)
        let installed = await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == wanted }
        return .supported(supported, installed: installed)
    }

    func install(_ locales: [Locale], progress: @escaping @MainActor @Sendable (Double) -> Void) async throws {
        // One request for every model, so the download ring covers them all.
        guard let request = try await AssetInventory.assetInstallationRequest(supporting: locales.map(Self.transcriber)) else { return }
        let observation = request.progress.observe(\.fractionCompleted, options: [.initial, .new]) { progressObject, _ in
            let fraction = progressObject.fractionCompleted
            Task { @MainActor in progress(fraction) }
        }
        defer { observation.invalidate() }
        try await request.downloadAndInstall()
    }

    func requestMicrophone() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func start(_ locales: [Locale]) async throws -> any DictationSession {
        // A model on the phone is shared by every app, a reservation is Alfred's own: without one the analysis fails
        // (`assetLocaleNotAllocated`) when the model was installed by the system or another app. Alfred reserves at most
        // two locales, Chinese and English, under `maximumReservedLocales`.
        // The last recording first: its engine and analyzer must be gone before a new one takes the same models.
        await LiveDictationSession.last?.finished()
        do {
            let reserved = await AssetInventory.reservedLocales.map { $0.identifier(.bcp47) }
            for locale in locales where !reserved.contains(locale.identifier(.bcp47)) {
                try await AssetInventory.reserve(locale: locale)
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw DictationStartFailure(step: .reserve, underlying: error)
        }
        return try await LiveDictationSession.start(transcribers: locales.map(Self.transcriber))
    }

    /// Transcription with the guesses that are still changing, so the field can show them as the owner speaks.
    static func transcriber(_ locale: Locale) -> SpeechTranscriber {
        SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
    }
}

/// One recording. The microphone is on from `start` until `stop`; an interruption, a lost route or a reset of the media
/// services stops it too. Its updates end once every transcriber has finished the audio it took, or failed.
@MainActor
final class LiveDictationSession: DictationSession {
    let updates: AsyncStream<DictationEvent>
    private let output: AsyncStream<DictationEvent>.Continuation
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let engine: AVAudioEngine
    private let analyzer: SpeechAnalyzer
    private let converter: ConverterBox
    /// The audio session's lease of this recording.
    private let lease: Int
    private var observers: [any NSObjectProtocol] = []
    private var isStopped = false
    /// The last session made: the next start waits for it to be done.
    static weak var last: LiveDictationSession?
    /// How long `finished()` waits for the analyzer before it cancels it.
    static let teardownBound = Duration.seconds(2)
    private var isTornDown = false
    private var teardownWaiters: [CheckedContinuation<Void, Never>] = []

    private init(
        engine: AVAudioEngine,
        analyzer: SpeechAnalyzer,
        converter: ConverterBox,
        input: AsyncStream<AnalyzerInput>.Continuation,
        lease: Int
    ) {
        (updates, output) = AsyncStream.makeStream()
        self.engine = engine
        self.analyzer = analyzer
        self.converter = converter
        self.input = input
        self.lease = lease
        Self.last = self
    }

    static func start(transcribers: [SpeechTranscriber]) async throws -> LiveDictationSession {
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: transcribers) else {
            throw DictationStartFailure(step: .format)
        }
        let analyzer = SpeechAnalyzer(modules: transcribers)
        do {
            try await analyzer.prepareToAnalyze(in: format)
            // A press that ended while the analyzer prepared never turns the microphone on.
            try Task.checkCancellation()
        } catch {
            await analyzer.cancelAndFinishNow()
            throw named(.prepare, error)
        }

        // Through the one owner of the session, which stops any speech first.
        let lease: Int
        do {
            lease = try AudioSessionOwner.shared.beginRecording()
        } catch {
            await analyzer.cancelAndFinishNow()
            throw named(.session, error)
        }

        let engine = AVAudioEngine()
        let (inputSequence, input) = AsyncStream<AnalyzerInput>.makeStream()
        // The route may not be ready right after the session went active: the format is read once the engine is
        // prepared, and read again a few times while it has no rate or channels.
        let converter: ConverterBox
        let inputFormat: AVAudioFormat
        do {
            inputFormat = try await readInputFormat(of: engine)
            guard let made = ConverterBox(from: inputFormat, to: format) else { throw DictationStartFailure(step: .converter) }
            converter = made
        } catch {
            AudioSessionOwner.shared.endRecording(lease)
            await analyzer.cancelAndFinishNow()
            throw error
        }
        let session = LiveDictationSession(engine: engine, analyzer: analyzer, converter: converter, input: input, lease: lease)
        // The engine records from `engine.start()` on, while the analyzer may still be starting: a press that ends
        // then cancels this task, and the microphone goes off at once rather than when the analyzer is ready.
        try await withTaskCancellationHandler {
            var step = DictationStep.tap
            do {
                let node = engine.inputNode
                try installTap(on: node, format: inputFormat, block: tap(converter, into: input))
                step = .engine
                try engine.start()
                step = .analyzer
                try await analyzer.start(inputSequence: inputSequence)
                try Task.checkCancellation()
            } catch {
                session.stop()
                throw named(step, error)
            }
        } onCancel: {
            Task { @MainActor in session.stop() }
        }
        session.readResults(of: transcribers)
        session.watchTheAudioSession()
        return session
    }

    /// The failure as a start failure that names the step; a cancellation stays one.
    private static func named(_ step: DictationStep, _ error: any Error) -> any Error {
        if error is CancellationError || error is DictationStartFailure { return error }
        return DictationStartFailure(step: step, underlying: error)
    }

    /// The input's format once the engine is prepared. No input route ready reads as a format without rate or
    /// channels, which cannot be tapped: it is read again up to 3 times, 100 ms apart, before the start fails.
    private static func readInputFormat(of engine: AVAudioEngine) async throws -> AVAudioFormat {
        let node = engine.inputNode
        engine.prepare()
        var format = node.outputFormat(forBus: 0)
        for _ in 0..<3 where !isUsableInput(sampleRate: format.sampleRate, channelCount: format.channelCount) {
            try await Task.sleep(for: .milliseconds(100))
            format = node.outputFormat(forBus: 0)
        }
        guard isUsableInput(sampleRate: format.sampleRate, channelCount: format.channelCount) else {
            throw DictationStartFailure(step: .input)
        }
        return format
    }

    /// Whether a tap may be installed on an input of this format: the engine raises an exception for a format without
    /// a sample rate or channels, which Swift cannot catch.
    nonisolated static func isUsableInput(sampleRate: Double, channelCount: UInt32) -> Bool {
        sampleRate.isFinite && sampleRate > 0 && channelCount > 0
    }

    /// Installs the tap through the call that returns its failure as an error. The older call, deprecated in iOS 27,
    /// raises an Objective-C exception instead, which ends the app.
    private static func installTap(on node: AVAudioNode, format: AVAudioFormat, block: @escaping AVAudioNodeTapBlock) throws {
        #if compiler(>=6.4)
        // The iOS 27 SDK imports this one as throwing, with a placeholder where the error pointer was.
        do {
            try node.__installTap(onBus: 0, bufferSize: 4096, format: format, error: (), block: block)
        } catch let failure as NSError {
            throw DictationStartFailure(step: .tap, underlying: failure)
        }
        #else
        node.installTap(onBus: 0, bufferSize: 4096, format: format, block: block)
        #endif
    }

    /// The tap runs on the audio thread, so it is made outside the main actor and holds nothing of it.
    nonisolated private static func tap(_ converter: ConverterBox, into input: AsyncStream<AnalyzerInput>.Continuation) -> AVAudioNodeTapBlock {
        { buffer, _ in
            if let converted = converter.convert(buffer) { input.yield(AnalyzerInput(buffer: converted)) }
        }
    }

    /// Reads every transcriber's results apart; the updates end only once each of them has ended or failed, so a
    /// late final of one is not cut off by the end of the other.
    private func readResults(of transcribers: [SpeechTranscriber]) {
        Task { [output] in
            await withTaskGroup(of: Void.self) { group in
                for (index, transcriber) in transcribers.enumerated() {
                    let results = transcriber.results
                    group.addTask {
                        do {
                            for try await result in results {
                                let text = String(result.text.characters)
                                output.yield(.update(result.isFinal ? .finalized(text) : .volatile(text), transcriber: index))
                            }
                            output.yield(.ended(transcriber: index))
                        } catch {
                            // The other goes on alone. An analyzer error fails every stream at once; then what each finalised is kept.
                            output.yield(.failed(transcriber: index))
                        }
                    }
                }
            }
            output.finish()
        }
    }

    private func watchTheAudioSession() {
        let center = NotificationCenter.default
        let audio = AVAudioSession.sharedInstance()
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: audio, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.interrupt() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: audio, queue: .main) { [weak self] note in
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))
            guard reason == .oldDeviceUnavailable || reason == .noSuitableRouteForCategory else { return }
            MainActor.assumeIsolated { self?.interrupt() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification, object: audio, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.interrupt() }
        })
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.interrupt() }
        })
    }

    private func interrupt() {
        guard !isStopped else { return }
        output.yield(.interrupted)
        stop()
    }

    func stop() {
        guard !isStopped else { return }
        isStopped = true
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        AudioSessionOwner.shared.endRecording(lease)
        // The tap is gone, so the converter is no longer used from the audio thread.
        if let rest = converter.flush() { input.yield(AnalyzerInput(buffer: rest)) }
        input.finish()
        Task { [analyzer, output] in
            do {
                try await analyzer.finalizeAndFinishThroughEndOfInput()
            } catch {
                await analyzer.cancelAndFinishNow()
                output.finish()
            }
            self.markTornDown()
        }
    }

    /// Returns once the engine is stopped, its tap removed and the analyzer finished. Past `teardownBound` the analyzer
    /// is cancelled instead of waited for.
    func finished() async {
        stop()
        guard !isTornDown else { return }
        await withCheckedContinuation { waiter in
            teardownWaiters.append(waiter)
            Task { [analyzer] in
                try? await Task.sleep(for: Self.teardownBound)
                guard !isTornDown else { return }
                await analyzer.cancelAndFinishNow()
                markTornDown()
            }
        }
    }

    private func markTornDown() {
        isTornDown = true
        let waiters = teardownWaiters
        teardownWaiters = []
        for waiter in waiters { waiter.resume() }
    }
}

/// The converter the audio thread uses while the tap is installed, and the main actor once it is removed.
private final class ConverterBox: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let format: AVAudioFormat

    init?(from input: AVAudioFormat, to output: AVAudioFormat) {
        guard let converter = AVAudioConverter(from: input, to: output) else { return nil }
        self.converter = converter
        format = output
    }

    /// The tapped buffer in the analyzer's format, or nil when there is nothing to hand on.
    func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 1024
        return run(capacity: capacity, feeding: InputFeed(buffer))
    }

    /// What the converter still holds once no more audio comes.
    func flush() -> AVAudioPCMBuffer? {
        run(capacity: 8192, feeding: InputFeed(nil))
    }

    private func run(capacity: AVAudioFrameCount, feeding feed: InputFeed) -> AVAudioPCMBuffer? {
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, status in feed.next(status) }
        guard status != .error, output.frameLength > 0 else { return nil }
        return output
    }
}

/// The one buffer a conversion is given, handed over once; without a buffer it ends the stream. The converter calls
/// the input block synchronously inside `convert`, so nothing here is touched from two threads.
private final class InputFeed: @unchecked Sendable {
    private var buffer: AVAudioPCMBuffer?
    private let endsStream: Bool

    init(_ buffer: AVAudioPCMBuffer?) {
        self.buffer = buffer
        endsStream = buffer == nil
    }

    func next(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
        if let buffer {
            self.buffer = nil
            status.pointee = .haveData
            return buffer
        }
        status.pointee = endsStream ? .endOfStream : .noDataNow
        return nil
    }
}
