import Foundation

/// Whether the phone can recognise speech in a language, on the device.
public enum DictationAvailability: Hashable, Sendable {
    case unsupported
    /// The recogniser supports the language as `locale`; its model may still have to be downloaded.
    case supported(Locale, installed: Bool)
}

/// What a dictation session reports while it runs.
public enum DictationUpdate: Hashable, Sendable {
    /// Text the recogniser will not change any more, following the finalised text before it.
    case finalized(String)
    /// The recogniser's current guess for what follows the finalised text. It replaces the guess before it.
    case volatile(String)
    /// The system took the microphone away (a call, a route lost). The session stops itself.
    case interrupted
}

/// One recording: the microphone is on from its start until `stop`, or until it stops itself. Its updates end once the
/// last results of the audio it took are in.
@MainActor
public protocol DictationSession: AnyObject {
    var updates: AsyncStream<DictationUpdate> { get }
    /// Turns the microphone off at once and lets the recogniser finish what it heard. Calling it again does nothing.
    func stop()
}

/// What the app asks of the system to turn speech into text on the phone, behind a protocol so tests can drive it.
@MainActor
public protocol DictationSystem {
    func availability(for locale: Locale) async -> DictationAvailability
    /// Downloads and installs the recogniser's model for `locale`, reporting the fraction done.
    func install(_ locale: Locale, progress: @escaping @MainActor @Sendable (Double) -> Void) async throws
    /// Asks the owner for the microphone; the system asks once, after that it only answers.
    func requestMicrophone() async -> Bool
    func start(_ locale: Locale) async throws -> any DictationSession
}

/// No dictation: the composer shows no microphone. The Mac app and the tests that do not dictate use it.
@MainActor
public struct NoDictation: DictationSystem {
    public init() {}
    public func availability(for locale: Locale) async -> DictationAvailability { .unsupported }
    public func install(_ locale: Locale, progress: @escaping @MainActor @Sendable (Double) -> Void) async throws {
        throw CancellationError()
    }
    public func requestMicrophone() async -> Bool { false }
    public func start(_ locale: Locale) async throws -> any DictationSession { throw CancellationError() }
}

/// What a session has recognised so far: the finalised results in order, and the latest guess after them.
public struct DictationTranscript: Hashable, Sendable {
    public private(set) var finalized = ""
    public private(set) var volatile = ""

    public init() {}

    public mutating func apply(_ update: DictationUpdate) {
        switch update {
        case let .finalized(text):
            finalized += text
            volatile = ""
        case let .volatile(text):
            volatile = text
        case .interrupted:
            break
        }
    }

    /// The whole text, with the guess that was not finalised.
    public var text: String {
        finalized + volatile
    }
}

/// Why the microphone is wanted for the current press.
enum MicrophoneWant: Equatable {
    case none
    /// A finger has been on the microphone since then: a tap or a hold, as its release tells.
    case finger(since: ContinuousClock.Instant)
    /// A hold proved before the press reached the model: the field's long press.
    case held
    /// A tap: on until the next tap.
    case tapped
}

/// Where dictation is for the composer.
public enum DictationState: Hashable, Sendable {
    case idle
    /// Asking for the microphone, or starting the recogniser.
    case preparing
    /// Downloading the recogniser's model, with the fraction done.
    case installing(Double)
    case listening(DictationTranscript)
    /// The microphone is off; the last results are on their way.
    case finishing(DictationTranscript)
}

/// How long a press has to be before it is a hold that records, how long it may record, and how long the last results may take.
public struct DictationTiming: Sendable {
    public var minimumHold: Duration
    public var limit: Duration
    public var finishing: Duration

    public init(minimumHold: Duration = .milliseconds(300), limit: Duration = .seconds(120), finishing: Duration = .seconds(5)) {
        self.minimumHold = minimumHold
        self.limit = limit
        self.finishing = finishing
    }
}
