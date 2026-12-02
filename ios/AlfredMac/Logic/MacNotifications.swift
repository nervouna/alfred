import AlfredAppCore
import AlfredKit
import UserNotifications

/// What the Mac app does with a notification, apart from the system calls that carry it out.
enum MacNotifications {
    /// What to do with a notification that arrives while the app is in front: nothing while the notification's own chat
    /// is on screen, because the chat already shows the message; a banner with sound otherwise.
    static func presentation(chatVisible: Bool) -> UNNotificationPresentationOptions {
        chatVisible ? [] : [.banner, .sound]
    }

    /// Whether the chat a notification belongs to is what the owner is reading: the window is visible to the owner (not
    /// hidden, minimized or covered), the sidebar shows that chat and not another chat or a list, and the model agrees (the
    /// app is active and paired, and the stream works).
    static func chatVisible(chatId: String, selected: SidebarItem, windowVisible: Bool, modelAllows: Bool) -> Bool {
        windowVisible && selected.chatId == chatId && modelAllows
    }

    /// The sidebar row a clicked notification opens: its bot's chat, or Alfred's when it names no bot.
    static func item(for target: NotificationTarget) -> SidebarItem {
        .chat(Bot.chatId(of: target.botId))
    }
}
