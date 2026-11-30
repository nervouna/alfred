import AlfredKit
import Foundation
import UserNotifications

/// What a notification from Alfred points at. The workbench puts `eventId` in the payload, `runId` when the message
/// came from a run, and `botId` when it came from a bot's chat (see `src/workbench/push.ts`).
struct NotificationTarget: Equatable, Sendable {
    /// The stored event the notification is about: a message, or a question.
    let eventId: Int64?
    let runId: String?
    /// The bot whose chat the notification is from; nil for Alfred's (the key is missing, empty or "alfred").
    let botId: String?

    init(eventId: Int64?, runId: String?, botId: String? = nil) {
        self.eventId = eventId
        self.runId = runId
        self.botId = botId
    }

    /// Reads the payload's custom keys. A key of the wrong type, or an event id that is not a positive whole number,
    /// is ignored.
    init(userInfo: [AnyHashable: Any]) {
        eventId = Self.eventId(userInfo["eventId"])
        runId = (userInfo["runId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        botId = (userInfo["botId"] as? String).flatMap { Bot.isAlfred($0.isEmpty ? nil : $0) ? nil : $0 }
    }

    private static func eventId(_ value: Any?) -> Int64? {
        let id: Int64?
        switch value {
        // A JSON number arrives as an NSNumber: a boolean is one too, and a fraction must not become a whole number.
        case let number as NSNumber:
            guard CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue == Double(number.int64Value) else { return nil }
            id = number.int64Value
        case let text as String:
            id = Int64(text)
        default:
            id = nil
        }
        return id.flatMap { $0 > 0 ? $0 : nil }
    }
}

/// What the app does with a notification that arrives while it is open.
enum NotificationPresentation {
    /// Nothing while the notification's own chat is on screen, because the chat already shows the message; a banner with
    /// sound otherwise.
    static func options(chatVisible: Bool) -> UNNotificationPresentationOptions {
        chatVisible ? [] : [.banner, .sound]
    }
}
