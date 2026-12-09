import Foundation

/// A time of day, 24-hour, from 00:00 to 23:59. It codes as `"HH:MM"`, and any other text does not decode.
public struct TimeOfDay: Codable, Hashable, Sendable {
    public let hour: Int
    public let minute: Int

    public init(hour: Int, minute: Int) {
        self.hour = hour
        self.minute = minute
    }

    public init(from decoder: any Decoder) throws {
        let text = try decoder.singleValueContainer().decode(String.self)
        let parts = text.split(separator: ":", omittingEmptySubsequences: false)
        let isTwoDigits = { (part: Substring) in part.count == 2 && part.allSatisfy { ("0"..."9").contains($0) } }
        guard parts.count == 2, parts.allSatisfy(isTwoDigits),
              let hour = Int(parts[0]), let minute = Int(parts[1]),
              (0...23).contains(hour), (0...59).contains(minute)
        else {
            throw DecodingError.dataCorrupted(.init(
                codingPath: decoder.codingPath,
                debugDescription: "\(text) is not a time as HH:MM, from 00:00 to 23:59"
            ))
        }
        self.hour = hour
        self.minute = minute
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(String(format: "%02d:%02d", hour, minute))
    }
}

/// A local calendar date with no time or zone. It codes as `"YYYY-MM-DD"`, and text that is not a date on the
/// calendar (`2026-02-30`, `2026-6-1`) does not decode.
public struct LocalDate: Codable, Hashable, Sendable, Comparable {
    public let year: Int
    public let month: Int
    public let day: Int

    public init(year: Int, month: Int, day: Int) {
        self.year = year
        self.month = month
        self.day = day
    }

    public init(from decoder: any Decoder) throws {
        let text = try decoder.singleValueContainer().decode(String.self)
        let parts = text.split(separator: "-", omittingEmptySubsequences: false)
        let isDigits = { (part: Substring, count: Int) in part.count == count && part.allSatisfy { ("0"..."9").contains($0) } }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC") ?? .gmt
        guard parts.count == 3, isDigits(parts[0], 4), isDigits(parts[1], 2), isDigits(parts[2], 2),
              let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2]),
              let date = calendar.date(from: DateComponents(year: year, month: month, day: day)),
              calendar.dateComponents([.year, .month, .day], from: date) == DateComponents(year: year, month: month, day: day)
        else {
            throw DecodingError.dataCorrupted(.init(
                codingPath: decoder.codingPath,
                debugDescription: "\(text) is not a date as YYYY-MM-DD"
            ))
        }
        self.year = year
        self.month = month
        self.day = day
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(String(format: "%04d-%02d-%02d", year, month, day))
    }

    public static func < (lhs: LocalDate, rhs: LocalDate) -> Bool {
        (lhs.year, lhs.month, lhs.day) < (rhs.year, rhs.month, rhs.day)
    }
}

/// When a task runs. It codes as an object whose `kind` is `once`, `daily`, `weekly`, `monthly` or `interval`. The
/// contract has no fallback for another kind, so one does not decode.
///
/// A recurring schedule may carry `until`, the last local day, inclusive, on which the task may run. A once schedule
/// has none.
public enum Schedule: Hashable, Sendable, Codable {
    /// Once, at a time. The task is done after it runs.
    case once(at: Date)
    case daily(time: TimeOfDay, until: LocalDate? = nil)
    /// On these ISO weekdays, 1 for Monday to 7 for Sunday, in ascending order.
    case weekly(days: [Int], time: TimeOfDay, until: LocalDate? = nil)
    /// On these days of the month, 1 to 31, in ascending order, 1 to 31 of them. A day the month does not have is
    /// skipped for that month, not moved.
    case monthly(days: [Int], time: TimeOfDay, until: LocalDate? = nil)
    /// Every this many hours.
    case interval(hours: Int, until: LocalDate? = nil)

    private enum CodingKeys: String, CodingKey {
        case kind, at, time, days, hours, until
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "once":
            self = .once(at: try container.decodeTimestamp(forKey: .at))
        case "daily":
            self = .daily(
                time: try container.decode(TimeOfDay.self, forKey: .time),
                until: try container.decodeIfPresent(LocalDate.self, forKey: .until)
            )
        case "weekly":
            self = .weekly(
                days: try container.decode([Int].self, forKey: .days),
                time: try container.decode(TimeOfDay.self, forKey: .time),
                until: try container.decodeIfPresent(LocalDate.self, forKey: .until)
            )
        case "monthly":
            let days = try container.decode([Int].self, forKey: .days)
            guard (1...31).contains(days.count), days.allSatisfy({ (1...31).contains($0) }),
                  zip(days, days.dropFirst()).allSatisfy({ $0 < $1 })
            else {
                throw DecodingError.dataCorruptedError(
                    forKey: .days,
                    in: container,
                    debugDescription: "monthly days are 1 to 31, ascending, with no repeat"
                )
            }
            self = .monthly(
                days: days,
                time: try container.decode(TimeOfDay.self, forKey: .time),
                until: try container.decodeIfPresent(LocalDate.self, forKey: .until)
            )
        case "interval":
            self = .interval(
                hours: try container.decode(Int.self, forKey: .hours),
                until: try container.decodeIfPresent(LocalDate.self, forKey: .until)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "unknown schedule \(kind)"
            )
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .once(at):
            try container.encode("once", forKey: .kind)
            try container.encodeTimestamp(at, forKey: .at)
        case let .daily(time, until):
            try container.encode("daily", forKey: .kind)
            try container.encode(time, forKey: .time)
            try container.encodeIfPresent(until, forKey: .until)
        case let .weekly(days, time, until):
            try container.encode("weekly", forKey: .kind)
            try container.encode(days, forKey: .days)
            try container.encode(time, forKey: .time)
            try container.encodeIfPresent(until, forKey: .until)
        case let .monthly(days, time, until):
            try container.encode("monthly", forKey: .kind)
            try container.encode(days, forKey: .days)
            try container.encode(time, forKey: .time)
            try container.encodeIfPresent(until, forKey: .until)
        case let .interval(hours, until):
            try container.encode("interval", forKey: .kind)
            try container.encode(hours, forKey: .hours)
            try container.encodeIfPresent(until, forKey: .until)
        }
    }
}
