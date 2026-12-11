import AlfredAppCore
import AlfredKit
import SwiftUI

@main
struct AlfredMacApp: App {
    @NSApplicationDelegateAdaptor(MacAppDelegate.self) private var delegate
    @State private var confirmsUnpairing = false

    private var model: AppModel { delegate.model }
    private var selection: ChatSelectionState { delegate.selection }

    var body: some Scene {
        // One window, on purpose: the model tracks one visible chat, so a second window sharing it would leave the
        // surviving window's chat collecting unread badges once the other closed.
        Window("Alfred", id: "main") {
            MacRootView(model: model, selection: selection, seen: delegate.seen, confirmsUnpairing: $confirmsUnpairing)
        }
        // No item is ever disabled, and each decides when it runs: SwiftUI gives an item its new state only when its menu is
        // opened, so one that was off at launch (no pairing, or a bot the stream had not brought yet) would stay off.
        .commands {
            CommandGroup(after: .appInfo) {
                Button("退出配对…") { if model.isPaired { confirmsUnpairing = true } }
            }
            CommandGroup(after: .textEditing) {
                // Without a pairing there is no field, and nothing happens.
                Button("搜索对话") { selection.searchRequests += 1 }
                    .keyboardShortcut("f")
            }
            CommandMenu("对话") {
                ForEach(1...ChatSelection.shortcutCount, id: \.self) { number in
                    Button(shortcutItem(number)?.chatId.map { name(of: $0) } ?? "对话 \(number)") {
                        if let item = shortcutItem(number) { selection.item = item }
                    }
                    .keyboardShortcut(KeyEquivalent(Character(String(number))), modifiers: .command)
                }
            }
        }
        Settings {
            MacSettingsView(model: model)
        }
    }

    /// What ⌘`number` selects now.
    private func shortcutItem(_ number: Int) -> SidebarItem? {
        SidebarItem.shortcut(number, botIds: model.bots.map(\.id), isPaired: model.isPaired)
    }

    private func name(of chatId: String) -> String {
        Bot.isAlfred(chatId) ? "Alfred" : (model.bots.first { $0.id == chatId }?.name ?? chatId)
    }
}

/// What the main window's sidebar selects, which the menu's shortcuts also set.
@MainActor
@Observable
final class ChatSelectionState {
    var item = SidebarItem.alfred
    /// Counts the times ⌘F asked for the search field: each one puts the cursor in it.
    var searchRequests = 0
}

extension AppModel {
    /// The model the Mac app runs on: credentials from the keychain (no access group: nothing else reads them), requests
    /// on the shared session, notifications from the system, registered for the APNs environment the build was signed
    /// for and as the Mac app (its bundle id is the topic the server sends to).
    static func live() -> AppModel {
        AppModel(
            store: KeychainCredentialStore(service: "alfred"),
            push: LivePushSystem(),
            pushEnvironment: PushToken.environment(),
            pushApp: .mac,
            // The Mac composer has no microphone.
            dictation: NoDictation(),
            // Nor does it read replies aloud.
            speech: NoSpeech(),
            fileCache: FileCache.standard(),
            eventCache: EventCache.standard(),
            seenIdeas: SeenIdeas(defaults: .standard),
            seenChats: SeenChats(defaults: .standard)
        )
    }
}
