import AlfredKit

/// A place the 对话 tab's stack can push: a chat, by its id (`Bot.alfredId` for Alfred's).
public struct ChatRoute: Hashable, Sendable {
    public let chatId: String

    public init(chatId: String) {
        self.chatId = chatId
    }

    public static let alfred = ChatRoute(chatId: Bot.alfredId)

    /// The `botId` a chat view takes: nil for Alfred's.
    public var botId: String? {
        Bot.isAlfred(chatId) ? nil : chatId
    }
}
