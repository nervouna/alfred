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
        .commands {
            CommandGroup(after: .appInfo) {
                Button("退出配对…") { confirmsUnpairing = true }
                    .disabled(!model.isPaired)
            }
            CommandGroup(after: .textEditing) {
                // Never disabled: SwiftUI gives an item its new state only when its menu is opened, so one that was off at
                // launch would keep its shortcut off. Without a pairing there is no field, and nothing happens.
                Button("搜索对话") { selection.searchRequests += 1 }
                    .keyboardShortcut("f")
            }
            CommandMenu("对话") {
                ForEach(1...ChatSelection.shortcutCount, id: \.self) { number in
                    let ids = ChatSelection.chatIds(botIds: model.bots.map(\.id))
                    let item = SidebarItem.shortcut(number, chatIds: ids)
                    Button(item?.chatId.map { name(of: $0) } ?? "对话 \(number)") {
                        if let item { selection.item = item }
                    }
                    .keyboardShortcut(KeyEquivalent(Character(String(number))), modifiers: .command)
                    .disabled(item == nil || !model.isPaired)
                }
            }
        }
        Settings {
            MacSettingsView(model: model)
        }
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
            seenIdeas: SeenIdeas(defaults: .standard),
            seenChats: SeenChats(defaults: .standard)
        )
    }
}
