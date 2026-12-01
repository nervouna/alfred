import AlfredAppCore
import AlfredKit
import SwiftUI

@main
struct AlfredMacApp: App {
    @State private var model = AppModel.live()
    @State private var selection = ChatSelectionState()
    @State private var confirmsUnpairing = false

    var body: some Scene {
        // One window, on purpose: the model tracks one visible chat, so a second window sharing it would leave the
        // surviving window's chat collecting unread badges once the other closed.
        Window("Alfred", id: "main") {
            MacRootView(model: model, selection: selection, confirmsUnpairing: $confirmsUnpairing)
        }
        .commands {
            CommandGroup(after: .appInfo) {
                Button("退出配对…") { confirmsUnpairing = true }
                    .disabled(!model.isPaired)
            }
            CommandMenu("对话") {
                ForEach(1...ChatSelection.shortcutCount, id: \.self) { number in
                    let ids = ChatSelection.chatIds(botIds: model.bots.map(\.id))
                    let chatId = ChatSelection.chatId(forShortcut: number, in: ids)
                    Button(chatId.map { name(of: $0) } ?? "对话 \(number)") {
                        if let chatId { selection.chatId = chatId }
                    }
                    .keyboardShortcut(KeyEquivalent(Character(String(number))), modifiers: .command)
                    .disabled(chatId == nil || !model.isPaired)
                }
            }
        }
    }

    private func name(of chatId: String) -> String {
        Bot.isAlfred(chatId) ? "Alfred" : (model.bots.first { $0.id == chatId }?.name ?? chatId)
    }
}

/// The chat the main window shows, which the menu's shortcuts also set.
@MainActor
@Observable
final class ChatSelectionState {
    var chatId = Bot.alfredId
}

extension AppModel {
    /// The model the Mac app runs on: credentials from the keychain (no access group: nothing else reads them), requests
    /// on the shared session. No notifications yet.
    static func live() -> AppModel {
        AppModel(
            store: KeychainCredentialStore(service: "alfred"),
            seenIdeas: SeenIdeas(defaults: .standard),
            seenChats: SeenChats(defaults: .standard)
        )
    }
}
