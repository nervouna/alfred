import AlfredAppCore
import UIKit
@preconcurrency import UserNotifications

/// Owns the model, and takes what only a delegate receives: the APNs token and the notifications. Everything it
/// decides lives in `AppModel`, `PushToken` and `NotificationPresentation`.
///
/// The notification methods stay on the main actor: the system's completion handler, which UIKit then acts on, has to be
/// called there, and a `nonisolated` async method would call it from a background thread.
final class AppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    let model = AppModel.live()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Set before the app finishes launching, so a notification that started the app is delivered to it.
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories(QuestionCategories.all)
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await model.registerPushToken(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        // Nothing to do: the next launch asks again.
    }

    /// A notification arrives while the app is open.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let target = NotificationTarget(userInfo: notification.request.content.userInfo)
        return NotificationPresentation.options(chatVisible: model.isChatVisible(botId: target.botId))
    }

    /// The owner tapped a notification, or one of its actions. A tap opens the chat; an answer action sends the answer
    /// and returns only when the request has ended, so that the system does not suspend the app before. The app may have
    /// been started in the background for it: only this delegate and the model exist then, and the model needs nothing
    /// but the credentials from the keychain. An action never changes the tab or the chat on show.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let content = response.notification.request.content
        switch response.actionIdentifier {
        case UNNotificationDefaultActionIdentifier:
            model.openChat(for: NotificationTarget(userInfo: content.userInfo))
        case let action where QuestionNotification.isAnswerAction(action):
            let reason = await model.answerQuestion(
                fromNotification: content.userInfo, category: content.categoryIdentifier, action: action
            )
            if let reason { await postFailure(reason, for: response.notification) }
        default:
            break
        }
    }

    /// Tells the owner an answer did not go through, in the question's thread, with its target so that a tap opens the
    /// chat at the question. It has no category, so it has no actions.
    private func postFailure(_ reason: String, for notification: UNNotification) async {
        let original = notification.request.content
        let content = UNMutableNotificationContent()
        content.title = original.title
        content.body = QuestionNotification.failureBody(reason)
        content.sound = .default
        content.threadIdentifier = original.threadIdentifier
        content.userInfo = QuestionNotification.failureUserInfo(from: original.userInfo)
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }
}
