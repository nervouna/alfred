import Foundation

/// What a watcher looks for in the value its pointer extracts. It codes as an object whose `kind` is `changes`,
/// `equals` or `contains`. The contract has no fallback for another kind, so one does not decode.
public enum WatcherCondition: Hashable, Sendable, Codable {
    /// The value differs from the last one Alfred read.
    case changes
    /// The value is this text.
    case equals(value: String)
    /// The value contains this text.
    case contains(value: String)

    private enum CodingKeys: String, CodingKey {
        case kind, value
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "changes":
            self = .changes
        case "equals":
            self = .equals(value: try container.decode(String.self, forKey: .value))
        case "contains":
            self = .contains(value: try container.decode(String.self, forKey: .value))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "unknown watcher condition \(kind)"
            )
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .changes:
            try container.encode("changes", forKey: .kind)
        case let .equals(value):
            try container.encode("equals", forKey: .kind)
            try container.encode(value, forKey: .value)
        case let .contains(value):
            try container.encode("contains", forKey: .kind)
            try container.encode(value, forKey: .value)
        }
    }
}

/// Whether a watcher is polled. `paused` carries a `pausedBy` reason on the watcher.
public struct WatcherStatus: ExtensibleString {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let active = WatcherStatus(rawValue: "active")
    public static let paused = WatcherStatus(rawValue: "paused")
}

/// Why a watcher is paused: the owner paused it, or five failures in a row did.
public struct WatcherPausedBy: ExtensibleString {
    public let rawValue: String

    public init(rawValue: String) {
        self.rawValue = rawValue
    }

    public static let owner = WatcherPausedBy(rawValue: "owner")
    public static let failures = WatcherPausedBy(rawValue: "failures")
}

/// A watcher: a rule Alfred's code polls. Alfred's own object, with every field the client shows.
public struct Watcher: Decodable, Identifiable, Hashable, Sendable {
    public let id: String
    /// The bot the watcher belongs to. Missing means Alfred, and so does `"alfred"`: see `Bot.isAlfred`.
    public let botId: String?
    public let title: String
    /// An absolute https URL Alfred fetches.
    public let url: String
    /// A JSON pointer (RFC 6901) into the response: the value the condition is checked against.
    public let pointer: String
    public let condition: WatcherCondition
    /// How often Alfred polls, in minutes, from 5 to 10080.
    public let intervalMinutes: Int
    /// The task a hit wakes. Absent when the watcher wakes none.
    public let taskId: String?
    public let status: WatcherStatus
    /// Why the watcher is paused. Present exactly when `status` is `paused`.
    public let pausedBy: WatcherPausedBy?
    /// Failures in a row, from 0 to 5.
    public let failures: Int
    /// The extracted value as compact JSON text, clipped by the server. Absent until a poll reads one.
    public let lastValue: String?
    /// Absent until the first poll.
    public let lastCheckedAt: Date?
    /// Absent until the watcher has hit.
    public let lastHitAt: Date?
    /// The last failure's message. Absent when the last poll did not fail.
    public let lastError: String?
    public let createdAt: Date
    public let updatedAt: Date

    private enum CodingKeys: String, CodingKey {
        case id, botId, title, url, pointer, condition, intervalMinutes, taskId, status, pausedBy, failures
        case lastValue, lastCheckedAt, lastHitAt, lastError, createdAt, updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        botId = try container.decodeIfPresent(String.self, forKey: .botId)
        title = try container.decode(String.self, forKey: .title)
        url = try container.decode(String.self, forKey: .url)
        pointer = try container.decode(String.self, forKey: .pointer)
        condition = try container.decode(WatcherCondition.self, forKey: .condition)
        intervalMinutes = try container.decode(Int.self, forKey: .intervalMinutes)
        taskId = try container.decodeIfPresent(String.self, forKey: .taskId)
        status = try container.decode(WatcherStatus.self, forKey: .status)
        pausedBy = try container.decodeIfPresent(WatcherPausedBy.self, forKey: .pausedBy)
        failures = try container.decode(Int.self, forKey: .failures)
        lastValue = try container.decodeIfPresent(String.self, forKey: .lastValue)
        lastCheckedAt = try container.decodeTimestampIfPresent(forKey: .lastCheckedAt)
        lastHitAt = try container.decodeTimestampIfPresent(forKey: .lastHitAt)
        lastError = try container.decodeIfPresent(String.self, forKey: .lastError)
        createdAt = try container.decodeTimestamp(forKey: .createdAt)
        updatedAt = try container.decodeTimestamp(forKey: .updatedAt)
    }
}
