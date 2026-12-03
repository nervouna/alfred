import AlfredAppCore
import UserNotifications

/// The categories of a question's notification: one per option count, each with an action per option. An action needs the
/// device unlocked and does not bring the app to the front.
enum QuestionCategories {
    static var all: Set<UNNotificationCategory> {
        Set(QuestionNotification.optionCounts.map(category(optionCount:)))
    }

    static func category(optionCount: Int) -> UNNotificationCategory {
        let actions = (1...optionCount).map { number in
            UNNotificationAction(
                identifier: QuestionNotification.actionIdentifier(number: number),
                title: QuestionNotification.actionTitle(number: number),
                options: [.authenticationRequired]
            )
        }
        return UNNotificationCategory(
            identifier: QuestionNotification.categoryIdentifier(optionCount: optionCount),
            actions: actions,
            intentIdentifiers: [],
            options: []
        )
    }
}
