import Foundation

/// Whether the phone can recognise speech in a language, on the device.
public enum DictationAvailability: Hashable, Sendable {
    case unsupported
    /// The recogniser supports the language as `locale`; its model may still have to be downloaded.
    case supported(Locale, installed: Bool)
}

/// What one transcriber of a session recognised.
public enum DictationUpdate: Hashable, Sendable {
    /// Text the recogniser will not change any more, following the finalised text before it.
    case finalized(String)
    /// The recogniser's current guess for what follows the finalised text. It replaces the guess before it.
    case volatile(String)
}

/// What a dictation session reports while it runs. A transcriber is named by the position of its locale in `start`.
public enum DictationEvent: Hashable, Sendable {
    case update(DictationUpdate, transcriber: Int)
    /// The transcriber has given its last result.
    case ended(transcriber: Int)
    /// The transcriber failed: what it recognised is not used, and nothing more comes from it.
    case failed(transcriber: Int)
    /// The system took the microphone away (a call, a route lost). The session stops itself.
    case interrupted
}

/// One recording, heard by one transcriber per locale on the same audio: the microphone is on from its start until
/// `stop`, or until it stops itself. Its updates end once every transcriber has ended or failed.
@MainActor
public protocol DictationSession: AnyObject {
    var updates: AsyncStream<DictationEvent> { get }
    /// Turns the microphone off at once and lets the recogniser finish what it heard. Calling it again does nothing.
    func stop()
    /// Returns once the session has fully stopped: the engine, its tap and the recogniser's analysis are done, so the
    /// next start does not overlap it. Stops the session first if it still runs. Bounded: a recogniser that does not
    /// finish soon is cancelled, so this never waits for ever.
    func finished() async
}

/// The step of starting a recording that failed.
public enum DictationStep: String, Hashable, Sendable {
    case reserve, format, prepare, session, input, converter, tap, engine, analyzer, start
}

/// A start that failed, with the step and the underlying error's domain and code where there is one.
public struct DictationStartFailure: Error, Hashable, Sendable {
    public let step: DictationStep
    public let domain: String?
    public let code: Int?

    public init(step: DictationStep, domain: String? = nil, code: Int? = nil) {
        self.step = step
        self.domain = domain
        self.code = code
    }

    public init(step: DictationStep, underlying error: any Error) {
        let failure = error as NSError
        self.init(step: step, domain: failure.domain, code: failure.code)
    }

    /// The short cause the owner can read out: the step, then the domain without its common affixes and the code.
    public var suffix: String {
        guard let code else { return step.rawValue }
        var name = domain ?? ""
        if name.hasPrefix("com.apple.") { name.removeFirst("com.apple.".count) }
        if name.hasSuffix("ErrorDomain") { name.removeLast("ErrorDomain".count) }
        return [step.rawValue, name, String(code)].filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// The cause of any error thrown by a start: a failure that names its step as it is, any other under `start`.
    public static func suffix(for error: any Error) -> String {
        if let failure = error as? DictationStartFailure { return failure.suffix }
        return DictationStartFailure(step: .start, underlying: error).suffix
    }
}

/// What the app asks of the system to turn speech into text on the phone, behind a protocol so tests can drive it.
@MainActor
public protocol DictationSystem {
    func availability(for locale: Locale) async -> DictationAvailability
    /// Downloads and installs the recogniser's models for `locales` in one request, reporting the fraction done.
    func install(_ locales: [Locale], progress: @escaping @MainActor @Sendable (Double) -> Void) async throws
    /// Asks the owner for the microphone; the system asks once, after that it only answers.
    func requestMicrophone() async -> Bool
    /// Starts one recording with a transcriber for each of `locales`, all on the same audio.
    func start(_ locales: [Locale]) async throws -> any DictationSession
}

/// No dictation: the composer shows no microphone. The Mac app and the tests that do not dictate use it.
@MainActor
public struct NoDictation: DictationSystem {
    public init() {}
    public func availability(for locale: Locale) async -> DictationAvailability { .unsupported }
    public func install(_ locales: [Locale], progress: @escaping @MainActor @Sendable (Double) -> Void) async throws {
        throw CancellationError()
    }
    public func requestMicrophone() async -> Bool { false }
    public func start(_ locales: [Locale]) async throws -> any DictationSession { throw CancellationError() }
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
        }
    }

    /// The whole text, with the guess that was not finalised.
    public var text: String {
        finalized + volatile
    }
}

/// What every transcriber of a session has recognised, and which have ended or failed. With two transcribers the
/// first is Chinese and the second English, and the Chinese transcript decides which one is the text: Chinese when it
/// holds a Han ideograph, otherwise English. A failed transcriber is left out, so the other one is the text alone.
public struct DictationHearing: Hashable, Sendable {
    public private(set) var transcripts: [DictationTranscript]
    private var ended: Set<Int> = []
    private var failed: Set<Int> = []

    public init(transcribers: Int) {
        transcripts = Array(repeating: DictationTranscript(), count: transcribers)
    }

    /// Takes in one event of the session. A transcriber that has ended or failed changes no more.
    public mutating func apply(_ event: DictationEvent) {
        switch event {
        case let .update(update, index):
            guard isOpen(index) else { return }
            transcripts[index].apply(update)
        case let .ended(index):
            guard isOpen(index) else { return }
            ended.insert(index)
        case let .failed(index):
            guard isOpen(index) else { return }
            failed.insert(index)
        case .interrupted:
            break
        }
    }

    private func isOpen(_ index: Int) -> Bool {
        transcripts.indices.contains(index) && !ended.contains(index) && !failed.contains(index)
    }

    /// Whether every transcriber has ended or failed: nothing more can change the text.
    public var isComplete: Bool {
        transcripts.indices.allSatisfy { !isOpen($0) }
    }

    /// What the field shows while the session runs: the chosen transcript so far, its guess included.
    public var live: DictationTranscript {
        chosen(by: \.text).map { transcripts[$0] } ?? DictationTranscript()
    }

    /// What the composer takes: the chosen transcriber's finalised text, chosen on the finalised texts, also after every
    /// transcriber failed. Nil only without transcribers.
    public var final: String? {
        chosen(by: \.finalized).map { transcripts[$0].finalized }
    }

    private func chosen(by text: (DictationTranscript) -> String) -> Int? {
        // A failure of one leaves the other's text. An analyzer error ends every stream at once, so when all have failed
        // what each finalised before still counts.
        let open = transcripts.indices.filter { !failed.contains($0) }
        let heard = open.isEmpty ? Array(transcripts.indices) : open
        guard heard.count == 2 else { return heard.first }
        // English unless the Chinese text holds Han, and never an empty English text over a Chinese one that heard words.
        let english = text(transcripts[1]).trimmingCharacters(in: .whitespacesAndNewlines)
        return Self.holdsHan(text(transcripts[0])) || english.isEmpty ? 0 : 1
    }

    /// Whether `text` holds at least one character of the Han script.
    static func holdsHan(_ text: String) -> Bool {
        text.range(of: "\\p{Script=Han}", options: .regularExpression) != nil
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

/// Whether a long press of the composer field talks. It does while the field is empty and nothing dictates, with or
/// without the keyboard, and while the press already holds the microphone. A focused field with a draft keeps the
/// system's long press (selection, cursor).
public func composerFieldTalks(
    microphoneAvailable: Bool, isFocused: Bool, isDraftEmpty: Bool, dictationState: DictationState, isHolding: Bool
) -> Bool {
    guard microphoneAvailable else { return false }
    if isFocused && !isDraftEmpty { return false }
    return isHolding || (isDraftEmpty && dictationState == .idle)
}
