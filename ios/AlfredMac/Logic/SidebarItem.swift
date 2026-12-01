import AlfredKit
import Foundation

/// What the sidebar of the main window selects: a chat, or one of the two lists below the chats.
enum SidebarItem: Hashable {
    case chat(String)
    case tasks
    case documents

    /// Alfred's chat, which the window opens on and falls back to.
    static let alfred = SidebarItem.chat(Bot.alfredId)

    /// The chat the item is, nil for the lists.
    var chatId: String? {
        if case let .chat(id) = self { id } else { nil }
    }

    /// The item to show: a chat while it is listed, else Alfred's; the two lists always.
    func resolved(chatIds: [String]) -> SidebarItem {
        guard case let .chat(id) = self else { return self }
        return .chat(ChatSelection.resolved(id, in: chatIds))
    }

    /// The item ⌘`number` selects: a chat only, never a list.
    static func shortcut(_ number: Int, chatIds: [String]) -> SidebarItem? {
        ChatSelection.chatId(forShortcut: number, in: chatIds).map(SidebarItem.chat)
    }
}
