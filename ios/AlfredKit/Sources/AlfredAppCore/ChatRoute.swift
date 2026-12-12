import AlfredKit

/// A place the 对话 tab's stack can push: a chat, by its id (`Bot.alfredId` for Alfred's), or the list of the bots' chats.
public struct ChatRoute: Hashable, Sendable {
    public let chatId: String
    /// Whether this is the list of the bots' chats (`ChatRoute.bots`) and no chat.
    public let isBotsList: Bool

    public init(chatId: String) {
        self.chatId = chatId
        isBotsList = false
    }

    private init(botsList: Void) {
        chatId = ""
        isBotsList = true
    }

    public static let alfred = ChatRoute(chatId: Bot.alfredId)

    /// The list of the bots' chats, which the 「Bots」 row of the chat list pushes. It has no chat id, so no chat check
    /// (`chatPath.last?.chatId`) can match it.
    public static let bots = ChatRoute(botsList: ())

    /// The `botId` a chat view takes: nil for Alfred's.
    public var botId: String? {
        Bot.isAlfred(chatId) ? nil : chatId
    }

    /// `path` with the list of the bots' chats, and what is pushed on it, cut off when no bot is listed: that list has
    /// nothing to show, so the stack falls back to what is below it.
    public static func withoutAnEmptyBotsList(_ path: [ChatRoute], botCount: Int) -> [ChatRoute] {
        guard botCount == 0, let index = path.firstIndex(of: .bots) else { return path }
        return Array(path[..<index])
    }

    /// What the 「Bots」 row of the chat list shows: the bots' unread counts, summed.
    public static func botsUnread(_ counts: [Int]) -> Int {
        counts.reduce(0, +)
    }
}
