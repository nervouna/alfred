import AlfredKit
import Foundation

/// A task's schedule in words: `每天 08:00`, `每周一、三、五 08:00`, `每个工作日 08:00`, `每 6 小时`,
/// `10月28日 09:00 一次`.
///
/// A time of day and the weekdays are in the owner's zone (the zone `GET /api/tasks` names), whatever zone the device
/// is in. When the device's clock reads differently, those schedules say whose time it is: `每天 08:00（台北时间）`.
/// A one-time run is an instant, so it shows on the device's own clock and needs no note.
public enum SchedulePresentation {
    private static let weekdayNames = ["一", "二", "三", "四", "五", "六", "日"]

    public static func words(_ schedule: Schedule, ownerZone: String?, deviceZone: TimeZone = .current, now: Date = Date()) -> String {
        let note = zoneNote(ownerZone: ownerZone, deviceZone: deviceZone, now: now).map { "（\($0)）" } ?? ""
        switch schedule {
        case let .daily(time, until):
            return "每天 \(clock(time))\(note)" + lastDay(until, now: now)
        case let .weekly(days, time, until):
            return "\(weekdays(days)) \(clock(time))\(note)" + lastDay(until, now: now)
        case let .monthly(days, time, until):
            return "每月 \(monthDays(days)) 日 \(clock(time))\(note)" + lastDay(until, now: now)
        case let .interval(hours, until):
            return "每 \(hours) 小时" + lastDay(until, now: now)
        case let .once(at):
            return "\(RunPresentation.dateTime(at, in: deviceZone)) 一次"
        }
    }

    /// Whose clock a time of day is on, when it is not the device's: the owner's city and `时间`, as in `台北时间`.
    /// Two zones count as the same when they have the same name, or the same offset from UTC at `now`: the clocks then
    /// read alike.
    public static func zoneNote(ownerZone: String?, deviceZone: TimeZone, now: Date = Date()) -> String? {
        guard let ownerZone, let owner = TimeZone(identifier: ownerZone),
              owner.identifier != deviceZone.identifier,
              owner.secondsFromGMT(for: now) != deviceZone.secondsFromGMT(for: now)
        else { return nil }
        return city(of: owner)
    }

    /// ` 到 12-31`, with the year when it is not this one (in UTC); nothing without a last day.
    private static func lastDay(_ until: LocalDate?, now: Date) -> String {
        guard let until else { return "" }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let thisYear = calendar.component(.year, from: now)
        let monthDay = String(format: "%02d-%02d", until.month, until.day)
        return until.year == thisYear ? " 到 \(monthDay)" : " 到 \(String(format: "%04d", until.year))-\(monthDay)"
    }

    /// `1、15`; a run of three or more days is a range, `1–5`.
    private static func monthDays(_ days: [Int]) -> String {
        var parts: [String] = []
        var run: [Int] = []
        func flush() {
            if run.count >= 3, let first = run.first, let last = run.last {
                parts.append("\(first)–\(last)")
            } else {
                parts += run.map(String.init)
            }
            run = []
        }
        for day in Set(days).sorted() {
            if let last = run.last, day != last + 1 { flush() }
            run.append(day)
        }
        flush()
        return parts.joined(separator: "、")
    }

    /// `08:00`.
    public static func clock(_ time: TimeOfDay) -> String {
        String(format: "%02d:%02d", time.hour, time.minute)
    }

    /// `每周一、三、五`, `每个工作日` for Monday to Friday and `每天` for all seven days.
    private static func weekdays(_ days: [Int]) -> String {
        let set = Set(days.filter { (1...7).contains($0) })
        if set.count == 7 { return "每天" }
        if set == [1, 2, 3, 4, 5] { return "每个工作日" }
        return "每周" + set.sorted().map { weekdayNames[$0 - 1] }.joined(separator: "、")
    }

    /// `台北时间`. The city is the zone's exemplar city in Chinese; a zone without one (`UTC`) goes by its own name.
    private static func city(of zone: TimeZone) -> String {
        let parts = zone.identifier.split(separator: "/")
        if parts.count > 1, parts.first != "Etc" {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "zh-Hans")
            formatter.timeZone = zone
            formatter.dateFormat = "VVV"
            return formatter.string(from: Date()) + "时间"
        }
        return (parts.last.map(String.init) ?? zone.identifier).replacingOccurrences(of: "_", with: " ") + " 时间"
    }
}
