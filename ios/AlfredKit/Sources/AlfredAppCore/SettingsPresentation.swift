import AlfredKit
import Foundation

/// What a stepper may do: the range the app may write for a setting (the contract's table) and how far one tap moves it.
public struct SettingsRange: Hashable, Sendable {
    public let bounds: ClosedRange<Double>
    public let step: Double

    /// The nearest value Alfred accepts: inside the range, and cleaned of the error that adding a step leaves.
    public func normalized(_ value: Double) -> Double {
        let rounded = (value * 100).rounded() / 100
        return min(max(rounded, bounds.lowerBound), bounds.upperBound)
    }
}

/// What came of an amount the owner typed into a cap's field.
public enum AmountEntry: Hashable, Sendable {
    /// The amount, rounded to the cent and inside the range.
    case amount(Double)
    /// Why it was refused, for the field to show: it names the range.
    case refused(String)
}

extension SettingsRange {
    /// The amount a typed text stands for. The decimal mark is the locale's (`٫` on `ar_EG`), and either of `.` and `,` is taken too
    /// when it is the only mark (a hardware keyboard types a point where the pad types a comma), unless exactly three
    /// digits follow it, which reads as a grouped thousand (`1,000`) and is refused rather than read as 1. The amount is
    /// rounded to the cent first and then held to the range, so 100.004 is 100 and 0.996 is 1.
    public func entry(_ text: String, locale: Locale = .current) -> AmountEntry {
        let notANumber = AmountEntry.refused("请输入 \(SettingsPresentation.cap(bounds.lowerBound)) 到 \(SettingsPresentation.cap(bounds.upperBound)) 之间的数字")
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        let own = Character(locale.decimalSeparator ?? ".")
        let isMark: (Character) -> Bool = { $0 == "." || $0 == "," || $0 == own }
        let marks = trimmed.filter(isMark)
        guard marks.count <= 1, trimmed.allSatisfy({ ($0 >= "0" && $0 <= "9") || isMark($0) }) else { return notANumber }
        var number = trimmed
        if let mark = marks.first {
            let after = trimmed[trimmed.index(after: trimmed.firstIndex(of: mark)!)...]
            if mark != own, after.count == 3 { return notANumber }
            number = trimmed.replacingOccurrences(of: String(mark), with: ".")
        }
        guard number.contains(where: { $0 >= "0" && $0 <= "9" }), let value = Double(number) else { return notANumber }
        let rounded = (value * 100).rounded() / 100
        guard bounds.contains(rounded) else {
            return .refused("须在 \(SettingsPresentation.cap(bounds.lowerBound)) 到 \(SettingsPresentation.cap(bounds.upperBound)) 之间")
        }
        return .amount(rounded)
    }

    /// The text an edit of `value` starts from: the plain number with the locale's decimal mark and no grouping, so what
    /// the owner sees is what `entry` reads back.
    public func editText(_ value: Double, locale: Locale = .current) -> String {
        let mark = locale.decimalSeparator ?? "."
        let cents = (value * 100).rounded() / 100
        var text = String(format: "%.2f", cents)
        while text.hasSuffix("0") { text.removeLast() }
        if text.hasSuffix(".") { text.removeLast() }
        return text.replacingOccurrences(of: ".", with: mark)
    }
}

/// How the settings read in the app: the words for the models and the units, the ranges and tiers the controls offer,
/// and the strings of the device and the version.
public enum SettingsPresentation {
    /// Every setting, in the contract's order: 全部恢复默认 resets these.
    public static let keys: [SettingKey] = [
        .model, .dailyBudgetUsd, .monthlyBudgetUsd, .runBudgetUsd, .sessionIdleHours, .compactTokens, .memoryScanMinutes, .memoryScanBudgetUsd, .ideasAt, .speechVoice,
    ]

    // The write ranges of the contract's table. A deployment may run outside them, and a stepper brings such a value in on
    // its first tap.
    public static let dailyBudget = SettingsRange(bounds: 1...100, step: 5)
    public static let monthlyBudget = SettingsRange(bounds: 1...1000, step: 50)
    public static let runBudget = SettingsRange(bounds: 1...20, step: 1)
    public static let sessionIdleHours = SettingsRange(bounds: 0...168, step: 1)
    public static let memoryScanMinutes = SettingsRange(bounds: 0...1440, step: 15)
    public static let memoryScanBudget = SettingsRange(bounds: 0.05...1, step: 0.05)

    /// The sizes the 压缩阈值 picker offers, besides 自动 (0, Claude Code's own window): 100k is the default.
    static let compactTokensSizes = [100_000, 200_000]

    /// The time the daily generation starts at when the owner turns it on.
    public static let defaultIdeasAt = TimeOfDay(hour: 8, minute: 0)

    // MARK: Words

    public static func modelName(_ model: TaskModel) -> String {
        switch model {
        case .sonnet: "Sonnet"
        case .opus: "Opus"
        case .haiku: "Haiku"
        default: model.rawValue
        }
    }

    /// A model ID as a reader writes it: `claude-sonnet-5-5` is `Claude Sonnet 5.5`, `deepseek-flash` is `DeepSeek Flash`,
    /// `gpt-6.3-astra` is `GPT-6.3 Astra`. Numbers that follow each other are one version.
    public static func readableModel(_ id: String) -> String {
        var words: [String] = []
        var previousWasNumber = false
        for part in id.split(separator: "-").map(String.init) {
            let isNumber = !part.isEmpty && part.allSatisfy { $0.isNumber || $0 == "." }
            if isNumber, previousWasNumber, !words.isEmpty {
                words[words.count - 1] += "." + part
            } else if isNumber, words.last == "GPT" {
                words[words.count - 1] = "GPT-" + part
            } else {
                words.append(brand(part))
            }
            previousWasNumber = isNumber
        }
        return words.joined(separator: " ")
    }

    private static func brand(_ word: String) -> String {
        switch word.lowercased() {
        case "gpt": "GPT"
        case "deepseek": "DeepSeek"
        case "openai": "OpenAI"
        default: word.prefix(1).uppercased() + word.dropFirst()
        }
    }

    /// The label of each tier on `models`, in the order sonnet, opus, haiku: the model's readable name, and when two tiers
    /// run the same model, the name and the tier (`GPT-6.3 Astra · Opus`), so the choices stay distinct. Nil `models`, or a
    /// tier it does not know, gives `fallback`'s label for the tier.
    public static func modelLabels(for tiers: [TaskModel], in models: ProviderModels?, fallback: (TaskModel) -> String) -> [TaskModel: String] {
        let names = tiers.map { tier in models?.modelId(for: tier).map(readableModel) }
        var labels: [TaskModel: String] = [:]
        for (index, tier) in tiers.enumerated() {
            guard let name = names[index] else {
                labels[tier] = fallback(tier)
                continue
            }
            labels[tier] = names.filter { $0 == name }.count > 1 ? "\(name) · \(modelName(tier))" : name
        }
        return labels
    }

    /// The models to pick from: the three, and the model the settings name if it is another, so the picker never
    /// misreports.
    public static func modelChoices(current: TaskModel?) -> [TaskModel] {
        let known: [TaskModel] = [.sonnet, .opus, .haiku]
        guard let current, !known.contains(current) else { return known }
        return known + [current]
    }

    /// A spend cap, as the owner set it: two decimals, like a task's cap.
    public static func cap(_ usd: Double) -> String {
        TaskPresentation.cap(usd)
    }

    /// What has been spent, like a run's cost: a fraction of a cent does not show as free.
    public static func spent(_ usd: Double) -> String {
        RunPresentation.cost(usd)
    }

    /// Idle hours before a new session: 关 for 0, which turns rotation off.
    public static func idleHours(_ hours: Double) -> String {
        hours == 0 ? "关" : "\(number(hours)) 小时"
    }

    /// Minutes between memory scans: 关 for 0, and hours once the minutes are a whole number of them.
    public static func scanInterval(_ minutes: Double) -> String {
        if minutes == 0 { return "关" }
        if minutes >= 60, minutes.truncatingRemainder(dividingBy: 60) == 0 { return "\(number(minutes / 60)) 小时" }
        return "\(number(minutes)) 分钟"
    }

    /// The context size that triggers compaction: 100k, 150k, or the number itself when it is not a whole thousand. 0 is
    /// 自动, Claude Code's own window.
    public static func compactTokens(_ tokens: Int) -> String {
        if tokens == 0 { return "自动" }
        return tokens % 1000 == 0 ? "\(tokens / 1000)k" : "\(tokens)"
    }

    /// The entries of the 压缩阈值 picker, in order: the sizes the app sends and the current one if it is none of them
    /// (the deployment set it) among them from small to large, then 自动.
    public static func compactTokensChoices(current: Int?) -> [Int] {
        var sizes = compactTokensSizes
        if let current, current != 0, !sizes.contains(current) {
            sizes.append(current)
            sizes.sort()
        }
        return sizes + [0]
    }

    /// A number without a decimal point when it is whole.
    private static func number(_ value: Double) -> String {
        value == value.rounded() ? String(Int(value)) : String(format: "%g", value)
    }

    // MARK: Notifications

    public static func authorizationLabel(_ authorization: NotificationAuthorization?) -> String {
        switch authorization {
        case .allowed?: "已开启"
        case .denied?: "已关闭"
        case .notDetermined?: "未询问"
        case nil: "—"
        }
    }

    // MARK: Time of day

    /// The 24-hour text of a time, as the contract has it.
    static func timeText(_ time: TimeOfDay) -> String {
        String(format: "%02d:%02d", time.hour, time.minute)
    }

    /// The zone the time picker works in. A time of day is a clock reading, not a moment, so it goes through a zone that
    /// has no daylight saving: the picker shows 02:30 on the day the clocks skip it.
    public static let timeZone = TimeZone.gmt

    private static let clock: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone.gmt
        return calendar
    }()

    /// The date a time picker shows for a time of day.
    public static func date(for time: TimeOfDay) -> Date {
        clock.date(from: DateComponents(year: 2001, month: 1, day: 1, hour: time.hour, minute: time.minute)) ?? Date(timeIntervalSinceReferenceDate: 0)
    }

    /// The time of day a time picker's date stands for.
    public static func time(of date: Date) -> TimeOfDay {
        let parts = clock.dateComponents([.hour, .minute], from: date)
        return TimeOfDay(hour: parts.hour ?? 0, minute: parts.minute ?? 0)
    }

    // MARK: The device and the app

    /// The host of the server the app is paired with.
    public static func serverHost(_ server: URL) -> String {
        server.host(percentEncoded: false) ?? server.absoluteString
    }

    /// The line at the bottom of the tab: `版本 1.0 (412 · c86573c)`, from the short version, the build number and the
    /// commit the build was made from. A part the bundle does not have is left out.
    public static func version(_ info: [String: Any]?) -> String {
        let version = info?["CFBundleShortVersionString"] as? String
        let built = [info?["CFBundleVersion"] as? String, info?["AlfredCommit"] as? String]
            .compactMap { $0 }
            .joined(separator: " · ")
        switch (version, built.isEmpty) {
        case let (version?, false): return "版本 \(version) (\(built))"
        case let (version?, true): return "版本 \(version)"
        case (nil, false): return "版本 (\(built))"
        case (nil, true): return "版本 —"
        }
    }

    // MARK: Failures

    /// Why a change was not saved, for the alert: the server's own words when it gave any.
    static func saveFailure(_ error: any Error) -> String {
        "设置没有保存：" + LoadFailure.commandMessage(for: error)
    }
}
