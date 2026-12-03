import Foundation

/// The notification categories and actions that answer a question, and the failure notification. The workbench sets the
/// category `question-2` to `question-4` and the payload's `question` (see `notificationFor` in `src/workbench/push.ts`).
public enum QuestionNotification {
    /// How many options an answerable question has.
    public static let optionCounts = 2...4
    /// What a failure says when the payload does not hold a question the action can answer.
    public static let unreadable = "这条通知里没有可回答的问题"
    public static let notPaired = "这台设备还没有配对"
    public static let noConnection = "没有网络连接"

    public static func categoryIdentifier(optionCount: Int) -> String { "question-\(optionCount)" }
    public static func actionIdentifier(number: Int) -> String { "answer-\(number)" }
    public static func actionTitle(number: Int) -> String { "选 \(number)" }
    public static func failureBody(_ reason: String) -> String { "没能回答：\(reason)" }

    /// Whether an action identifier is one of ours, well-formed or not.
    public static func isAnswerAction(_ identifier: String) -> Bool { identifier.hasPrefix("answer-") }

    /// The keys that make a notification open the chat at the question: what a failure notification carries over.
    public static func failureUserInfo(from userInfo: [AnyHashable: Any]) -> [AnyHashable: Any] {
        var info: [AnyHashable: Any] = [:]
        for key in ["eventId", "runId", "botId"] {
            if let value = userInfo[key] { info[key] = value }
        }
        return info
    }

    /// The number in `<prefix><number>`, written as a plain count: no sign, no leading zero.
    fileprivate static func number(_ identifier: String, prefix: String) -> Int? {
        guard identifier.hasPrefix(prefix) else { return nil }
        let digits = String(identifier.dropFirst(prefix.count))
        guard let number = Int(digits), String(number) == digits, number > 0 else { return nil }
        return number
    }
}

/// The answer an action stands for, read strictly from the payload: an id, a text and as many labels as the category
/// says, all non-empty strings, and an action whose number has a label.
public struct NotificationAnswer: Equatable, Sendable {
    public let questionId: String
    /// The question's text, which is the key of the answer.
    public let key: String
    public let label: String

    public init?(userInfo: [AnyHashable: Any], category: String, action: String) {
        guard let count = QuestionNotification.number(category, prefix: "question-"), QuestionNotification.optionCounts.contains(count),
              let number = QuestionNotification.number(action, prefix: "answer-"),
              let question = userInfo["question"] as? [String: Any],
              let id = question["id"] as? String, !id.isEmpty,
              let text = question["text"] as? String, !text.isEmpty,
              let options = question["options"] as? [Any],
              options.count == count
        else { return nil }
        var labels: [String] = []
        for option in options {
            guard let label = option as? String, !label.isEmpty else { return nil }
            labels.append(label)
        }
        guard number <= labels.count else { return nil }
        questionId = id
        key = text
        label = labels[number - 1]
    }
}
