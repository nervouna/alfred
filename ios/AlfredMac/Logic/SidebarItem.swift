import AlfredAppCore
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

    /// The tab the model keeps for what the sidebar shows, so that what it decides by the tab (unread counts, notification
    /// banners) follows the window: the lists are not the chat.
    var tab: AppTab {
        switch self {
        case .chat: .chat
        case .tasks: .tasks
        case .documents: .documents
        }
    }

    /// The item to show: a chat while it is listed, else Alfred's; the two lists always.
    func resolved(chatIds: [String]) -> SidebarItem {
        guard case let .chat(id) = self else { return self }
        return .chat(ChatSelection.resolved(id, in: chatIds))
    }

    /// The item ⌘`number` selects: a chat only, never a list; nil past the last chat and without a pairing.
    static func shortcut(_ number: Int, botIds: [String], isPaired: Bool) -> SidebarItem? {
        guard isPaired else { return nil }
        return ChatSelection.chatId(forShortcut: number, in: ChatSelection.chatIds(botIds: botIds)).map(SidebarItem.chat)
    }
}
