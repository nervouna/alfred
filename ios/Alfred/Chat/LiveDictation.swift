import AlfredAppCore
import AVFoundation
import Speech

/// Dictation on the phone: the microphone through `AVAudioEngine` into `SpeechAnalyzer` with `SpeechTranscriber`,
/// whose models run on the device. No audio is written anywhere or sent anywhere.
@MainActor
struct LiveDictation: DictationSystem {
    func availability(for locale: Locale) async -> DictationAvailability {
        guard SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
            return .unsupported
        }
        let wanted = supported.identifier(.bcp47)
        let installed = await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == wanted }
        return .supported(supported, installed: installed)
    }

    func install(_ locale: Locale, progress: @escaping @MainActor @Sendable (Double) -> Void) async throws {
        guard let request = try await AssetInventory.assetInstallationRequest(supporting: [Self.transcriber(locale)]) else { return }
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

    func start(_ locale: Locale) async throws -> any DictationSession {
        // A model on the phone is shared by every app, a reservation is Alfred's own: without one the analysis fails
        // (`assetLocaleNotAllocated`) when the model was installed by the system or another app. Alfred reserves one
        // locale, well under `maximumReservedLocales`.
        let wanted = locale.identifier(.bcp47)
        if await !AssetInventory.reservedLocales.contains(where: { $0.identifier(.bcp47) == wanted }) {
            try await AssetInventory.reserve(locale: locale)
        }
        return try await LiveDictationSession.start(transcriber: Self.transcriber(locale))
    }

    /// Transcription with the guesses that are still changing, so the field can show them as the owner speaks.
    static func transcriber(_ locale: Locale) -> SpeechTranscriber {
        SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
    }
}

enum DictationFailure: Error {
    case noAudioFormat
}

/// One recording. The microphone is on from `start` until `stop`; an interruption, a lost route or a reset of the media
/// services stops it too. Its updates end once the analyzer has finished the audio it took, or failed.
@MainActor
final class LiveDictationSession: DictationSession {
    let updates: AsyncStream<DictationUpdate>
    private let output: AsyncStream<DictationUpdate>.Continuation
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let engine: AVAudioEngine
    private let analyzer: SpeechAnalyzer
    private let converter: ConverterBox
    /// The audio session's lease of this recording.
    private let lease: Int
    private var observers: [any NSObjectProtocol] = []
    private var isStopped = false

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
    }

    static func start(transcriber: SpeechTranscriber) async throws -> LiveDictationSession {
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw DictationFailure.noAudioFormat
        }
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: format)
        // A press that ended while the analyzer prepared never turns the microphone on.
        try Task.checkCancellation()

        // Through the one owner of the session, which stops any speech first.
        let lease = try AudioSessionOwner.shared.beginRecording()

        let engine = AVAudioEngine()
        let (inputSequence, input) = AsyncStream<AnalyzerInput>.makeStream()
        let inputFormat = engine.inputNode.outputFormat(forBus: 0)
        guard let converter = ConverterBox(from: inputFormat, to: format) else {
            AudioSessionOwner.shared.endRecording(lease)
            throw DictationFailure.noAudioFormat
        }
        let session = LiveDictationSession(engine: engine, analyzer: analyzer, converter: converter, input: input, lease: lease)
        // The engine records from `engine.start()` on, while the analyzer may still be starting: a press that ends
        // then cancels this task, and the microphone goes off at once rather than when the analyzer is ready.
        try await withTaskCancellationHandler {
            do {
                let node = engine.inputNode
                node.installTap(onBus: 0, bufferSize: 4096, format: inputFormat, block: tap(converter, into: input))
                engine.prepare()
                try engine.start()
                try await analyzer.start(inputSequence: inputSequence)
                try Task.checkCancellation()
            } catch {
                session.stop()
                throw error
            }
        } onCancel: {
            Task { @MainActor in session.stop() }
        }
        session.readResults(of: transcriber)
        session.watchTheAudioSession()
        return session
    }

    /// The tap runs on the audio thread, so it is made outside the main actor and holds nothing of it.
    nonisolated private static func tap(_ converter: ConverterBox, into input: AsyncStream<AnalyzerInput>.Continuation) -> AVAudioNodeTapBlock {
        { buffer, _ in
            if let converted = converter.convert(buffer) { input.yield(AnalyzerInput(buffer: converted)) }
        }
    }

    private func readResults(of transcriber: SpeechTranscriber) {
        Task { [output] in
            do {
                for try await result in transcriber.results {
                    let text = String(result.text.characters)
                    output.yield(result.isFinal ? .finalized(text) : .volatile(text))
                }
            } catch {
                // A failed analysis ends the updates like a finished one; the model keeps what it has.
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
        }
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
