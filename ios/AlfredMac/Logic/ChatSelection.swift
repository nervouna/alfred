import AlfredKit
import Foundation

/// Which chats the Mac app lists, and how ⌘1 to ⌘9 reach them.
enum ChatSelection {
    /// The most chats the shortcuts reach: ⌘1 to ⌘9.
    static let shortcutCount = 9

    /// The chat ids in the order the sidebar lists them: Alfred first, then the bots in the order of `botIds`.
    static func chatIds(botIds: [String]) -> [String] {
        [Bot.alfredId] + botIds
    }

    /// The chat ⌘`number` selects, counting from 1; nil past the last chat or past nine.
    static func chatId(forShortcut number: Int, in chatIds: [String]) -> String? {
        guard (1...shortcutCount).contains(number), number <= chatIds.count else { return nil }
        return chatIds[number - 1]
    }

    /// The chat to show: the one selected while it is listed, else Alfred's.
    static func resolved(_ selected: String, in chatIds: [String]) -> String {
        chatIds.contains(selected) ? selected : Bot.alfredId
    }
}
