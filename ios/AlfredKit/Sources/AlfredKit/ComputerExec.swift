import Foundation

/// One call of a bot's `computer_exec`, as a `computer.exec` event records it. The app has no screen for it: it decodes
/// the event and ignores it. The record holds the command (cut when it was long) and the size of the output, never the output.
public struct ComputerExecRecord: Decodable, Hashable, Sendable {
    /// What a job may do on a computer. `none` is not one: a withdrawn grant sends nothing.
    public enum Profile: String, Decodable, Hashable, Sendable {
        case observe
        case operate
    }

    /// Why a call ended with no exit.
    public enum Failure: String, Decodable, Hashable, Sendable {
        case offline
        case lost
        case noExit = "no-exit"
        case closed
        case aborted
    }

    /// What stopped a job that did not end on its own.
    public enum Stop: String, Decodable, Hashable, Sendable {
        case timeout
        case cancel
        case outputCap = "output-cap"
    }

    /// The bot's id; `alfred` is Alfred itself.
    public let botId: String
    public let computerId: String
    public let computerName: String
    public let runId: String?
    /// The command as recorded: cut to a size cap, which `cut` says it was.
    public let argv: [String]
    public let cwd: String?
    public let cut: Bool
    public let profile: Profile
    /// Null when the job gave no exit (`error` is then set) or a signal ended it (`signal` is then set).
    public let exitCode: Int?
    public let signal: String?
    public let error: Failure?
    public let stoppedBy: Stop?
    public let durationMs: Int
    public let stdoutBytes: Int
    public let stderrBytes: Int
}
