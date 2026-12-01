import UserNotifications

/// What the app does with a notification that arrives while it is open.
enum NotificationPresentation {
    /// Nothing while the notification's own chat is on screen, because the chat already shows the message; a banner with
    /// sound otherwise.
    static func options(chatVisible: Bool) -> UNNotificationPresentationOptions {
        chatVisible ? [] : [.banner, .sound]
    }
}
