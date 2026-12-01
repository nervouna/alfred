import Foundation

/// What the owner lets a bot do on a computer. `none` withdraws an earlier grant.
public enum ComputerProfile: String, Decodable, Hashable, Sendable {
    case observe
    case operate
    case none
}

/// The owner's decision about a bot's access to a computer, as a `computer.access` event carries it. The app has no
/// screen for it: it decodes the event and ignores it.
public struct ComputerAccessChange: Decodable, Hashable, Sendable {
    /// The bot's id; `alfred` is Alfred itself.
    public let botId: String
    /// The computer's device id.
    public let computerId: String
    /// The computer's name when the owner decided.
    public let computerName: String
    public let profile: ComputerProfile
}
