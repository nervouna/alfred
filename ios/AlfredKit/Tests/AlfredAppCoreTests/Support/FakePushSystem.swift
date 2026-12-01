@testable import AlfredAppCore

/// Records what the app asks of the system for notifications, in order.
@MainActor
final class FakePushSystem: PushSystem {
    enum Call: Equatable {
        case requestAuthorization
        case register
        case unregister
    }

    private(set) var calls: [Call] = []
    /// What the owner has allowed, as the system answers when asked. Asking is not a call in `calls`.
    var allowed: NotificationAuthorization = .notDetermined
    /// How many times the app opened the system's notification settings.
    private(set) var openedSettings = 0

    func authorization() async -> NotificationAuthorization {
        allowed
    }

    func openNotificationSettings() {
        openedSettings += 1
    }

    func requestAuthorization() {
        calls.append(.requestAuthorization)
    }

    func registerForRemoteNotifications() {
        calls.append(.register)
    }

    func unregisterForRemoteNotifications() {
        calls.append(.unregister)
    }
}
