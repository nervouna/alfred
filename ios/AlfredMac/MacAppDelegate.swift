import AlfredAppCore
import AlfredKit
import AppKit
@preconcurrency import UserNotifications

/// Owns the model and the sidebar selection, and takes what only a delegate receives: the APNs token and the
/// notifications. What it decides lives in `AppModel` and `MacNotifications`.
///
/// The notification methods stay on the main actor, as the iPhone's do: the system's completion handling has to run there.
@MainActor
final class MacAppDelegate: NSObject, NSApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    let model: AppModel
    let selection = ChatSelectionState()
    let seen: MacChatSeen

    override init() {
        let model = AppModel.live()
        self.model = model
        seen = MacChatSeen(model: model)
        super.init()
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        // Set before the app finishes launching, so a notification that started the app is delivered to it.
        UNUserNotificationCenter.current().delegate = self
    }

    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await model.registerPushToken(deviceToken) }
    }

    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        // Nothing to do: the next launch asks again.
    }

    /// A notification arrives while the app is in front.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let target = NotificationTarget(userInfo: notification.request.content.userInfo)
        let chatId = Bot.chatId(of: target.botId)
        // What the Mac shows decides, not the model's tab or its fallback for a list of no bots: the sidebar's selection
        // (as the window resolves it) and whether the window is visible.
        let chatIds = ChatSelection.chatIds(botIds: model.bots.map(\.id))
        let visible = MacNotifications.chatVisible(
            chatId: chatId,
            selected: selection.item.resolved(chatIds: chatIds),
            windowVisible: seen.isWindowVisible,
            modelAllows: model.isChatVisible(botId: target.botId)
        )
        return MacNotifications.presentation(chatVisible: visible)
    }

    /// The owner clicked a notification: select its chat in the sidebar and reveal what it was about.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let target = NotificationTarget(userInfo: response.notification.request.content.userInfo)
        selection.item = MacNotifications.item(for: target)
        model.openChat(for: target)
        showMainWindow()
    }

    /// Brings the main window forward. Activating the app alone leaves a minimized window in the Dock.
    private func showMainWindow() {
        let app = NSApplication.shared
        app.activate()
        let main = app.windows.filter { $0.identifier?.rawValue.hasPrefix("main") == true }
        for window in main.isEmpty ? app.windows.filter(\.isMiniaturized) : main {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
        }
    }
}
