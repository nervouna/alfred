import AlfredAppCore
import AlfredKit

extension AppModel {
    /// The model the app runs on: credentials from the keychain, requests on the shared session, notifications from
    /// the system, registered for the APNs environment the build was signed for.
    static func live() -> AppModel {
        AppModel(
            store: AppKeychain.store(),
            push: LivePushSystem(),
            pushEnvironment: PushToken.environment(),
            draftFile: .standard,
            fileCache: FileCache.standard(),
            eventCache: EventCache.standard(),
            seenIdeas: SeenIdeas(defaults: .standard),
            seenChats: SeenChats(defaults: .standard)
        )
    }
}
