import AlfredAppCore

/// What the Mac app does each time it starts, once its window is up.
@MainActor
enum MacLaunch {
    /// The window is the app: the stream runs as long as it does. While paired, each launch asks for notification
    /// permission and an APNs token again, so an install paired before push existed gets one and a token that changed is
    /// sent again, as the iPhone does at its launch.
    static func start(_ model: AppModel) {
        model.foreground()
        model.startPush()
    }
}
