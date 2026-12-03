import Foundation

/// What the sidebar's search decides apart from the views.
enum MacSearch {
    /// Whether the query puts results in the place of the chats: a blank one does not.
    static func isSearching(_ query: String) -> Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The sidebar row a result's chat is, nil when the chat is not listed any more (its bot went meanwhile): the result
    /// then opens nothing rather than falling back to Alfred's chat.
    static func item(forChat chatId: String, chatIds: [String]) -> SidebarItem? {
        chatIds.contains(chatId) ? .chat(chatId) : nil
    }

    /// The result Return chooses: the highlighted one, if the list still has it.
    static func chosen(highlighted: String?, listed: [String]) -> String? {
        highlighted.flatMap { listed.contains($0) ? $0 : nil }
    }
}
