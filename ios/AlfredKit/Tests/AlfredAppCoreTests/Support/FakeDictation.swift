import Foundation

@testable import AlfredAppCore

/// A recogniser the test speaks through: it records what the model asks of it, and each session's updates are what the
/// test says.
@MainActor
final class FakeDictation: DictationSystem {
    /// What the phone answers for each language identifier; any other is unsupported.
    var availabilities: [String: DictationAvailability] = ["zh-CN": .supported(Locale(identifier: "zh-CN"), installed: true)]
    var microphoneAllowed = true
    /// When set, a request for the microphone waits until the test answers it with `answerMicrophone`.
    var holdsMicrophoneRequest = false
    private var microphoneWaiter: CheckedContinuation<Bool, Never>?
    private(set) var microphoneRequests = 0
    /// The locales of each install request and each start, in order.
    private(set) var installs: [[Locale]] = []
    private(set) var starts: [[Locale]] = []
    private(set) var sessions: [FakeDictationSession] = []

    func availability(for locale: Locale) async -> DictationAvailability {
        availabilities[locale.identifier(.bcp47)] ?? .unsupported
    }

    func install(_ locales: [Locale], progress: @escaping @MainActor @Sendable (Double) -> Void) async throws {
        installs.append(locales)
        progress(0.5)
        for locale in locales {
            availabilities[locale.identifier(.bcp47)] = .supported(locale, installed: true)
        }
    }

    func requestMicrophone() async -> Bool {
        microphoneRequests += 1
        guard holdsMicrophoneRequest else { return microphoneAllowed }
        return await withCheckedContinuation { microphoneWaiter = $0 }
    }

    func answerMicrophone(_ allowed: Bool) {
        microphoneWaiter?.resume(returning: allowed)
        microphoneWaiter = nil
    }

    var isAskingForMicrophone: Bool { microphoneWaiter != nil }

    /// When set, a start waits until the test lets it finish with `finishStart`.
    var holdsStart = false
    private var startWaiter: CheckedContinuation<Void, Never>?
    var isStarting: Bool { startWaiter != nil }

    func finishStart() {
        startWaiter?.resume()
        startWaiter = nil
    }

    /// Called when a start begins, before the session exists: a shared log orders it against other fakes.
    var onStart: (() -> Void)?

    /// When set, a start throws it.
    var startError: (any Error)?
    /// What each session's `finished()` does while this is set: the test ends it with `finishSessions`.
    var holdsFinish = false {
        didSet { for session in sessions { session.holdsFinish = holdsFinish } }
    }

    func finishSessions() {
        holdsFinish = false
        for session in sessions { session.releaseFinish() }
    }

    func start(_ locales: [Locale]) async throws -> any DictationSession {
        starts.append(locales)
        onStart?()
        if let startError { throw startError }
        let session = FakeDictationSession()
        session.holdsFinish = holdsFinish
        if holdsStart { await withCheckedContinuation { startWaiter = $0 } }
        sessions.append(session)
        return session
    }
}

/// A session whose microphone is "on" until `stop`. By default its updates end when it is stopped, as the recogniser's
/// do once the last results are in; `endsOnStop = false` keeps them open, for a recogniser that is late. Each
/// transcriber's results, end and failure are said apart.
@MainActor
final class FakeDictationSession: DictationSession {
    let updates: AsyncStream<DictationEvent>
    private let continuation: AsyncStream<DictationEvent>.Continuation
    var endsOnStop = true
    private(set) var stops = 0
    /// While set, `finished()` waits for `releaseFinish`.
    var holdsFinish = false
    private var finishWaiters: [CheckedContinuation<Void, Never>] = []
    private(set) var finishedCalls = 0

    init() {
        (updates, continuation) = AsyncStream.makeStream()
    }

    func finished() async {
        finishedCalls += 1
        stop()
        guard holdsFinish else { return }
        await withCheckedContinuation { finishWaiters.append($0) }
    }

    func releaseFinish() {
        holdsFinish = false
        for waiter in finishWaiters { waiter.resume() }
        finishWaiters = []
    }

    var isMicrophoneOn: Bool { stops == 0 }

    func stop() {
        stops += 1
        if endsOnStop { continuation.finish() }
    }

    /// A result of transcriber `index`: the first, the only one when a single locale is dictated.
    func say(_ update: DictationUpdate, on index: Int = 0) {
        continuation.yield(.update(update, transcriber: index))
    }

    func say(_ event: DictationEvent) {
        continuation.yield(event)
    }

    /// Transcriber `index` has given its last result; the updates stay open.
    func end(_ index: Int) {
        continuation.yield(.ended(transcriber: index))
    }

    func fail(_ index: Int) {
        continuation.yield(.failed(transcriber: index))
    }

    /// Ends the updates: every transcriber is done.
    func end() {
        continuation.finish()
    }
}
