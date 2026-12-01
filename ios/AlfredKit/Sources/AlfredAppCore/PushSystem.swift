import Foundation

/// What the owner has let Alfred do with notifications.
public enum NotificationAuthorization: Hashable {
    /// Notifications may be shown (a provisional authorization counts: they arrive quietly).
    case allowed
    /// The owner refused, or turned them off in the system's settings.
    case denied
    /// The system has not asked yet.
    case notDetermined
}

/// What the app asks of the system for notifications, behind a protocol so tests can watch the asking.
@MainActor
public protocol PushSystem {
    /// Asks the owner for permission to show alerts, play sounds and badge the icon. The system asks once; after that
    /// it only answers.
    func requestAuthorization()
    /// Asks the system for an APNs device token, which arrives at the app delegate.
    func registerForRemoteNotifications()
    func unregisterForRemoteNotifications()
    /// What the owner has allowed right now. The owner can change it in the system's settings at any time.
    func authorization() async -> NotificationAuthorization
    /// Opens the system's settings for this app's notifications.
    func openNotificationSettings()
}

/// A system that does nothing, for a model that is not the app's own.
@MainActor
public struct NoPushSystem: PushSystem {
    public init() {}
    public func requestAuthorization() {}
    public func registerForRemoteNotifications() {}
    public func unregisterForRemoteNotifications() {}
    public func authorization() async -> NotificationAuthorization { .notDetermined }
    public func openNotificationSettings() {}
}
