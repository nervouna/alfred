import AlfredKit
import SwiftUI

/// A bot's picture: the first character of its name on a colour derived from its id, in a circle.
struct BotMonogram: View {
    let name: String
    let id: String
    var diameter: CGFloat = 48

    var body: some View {
        Text(Self.letter(of: name))
            .font(.system(size: diameter * 0.46, weight: .semibold, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: diameter, height: diameter)
            .background(Self.color(of: id), in: .circle)
            .accessibilityHidden(true)
    }

    /// The name's first character.
    static func letter(of name: String) -> String {
        name.first.map { String($0) } ?? "?"
    }

    /// The hue of an id, 0 to 1: the same on every launch (`hashValue` is seeded per process), so a bot keeps its colour.
    static func hue(of id: String) -> Double {
        var hash: UInt32 = 2_166_136_261
        for byte in id.utf8 {
            hash = (hash ^ UInt32(byte)) &* 16_777_619
        }
        return Double(hash % 360) / 360
    }

    static func color(of id: String) -> Color {
        Color(hue: hue(of: id), saturation: 0.55, brightness: 0.7)
    }
}

/// The tag an item of a bot carries in 任务 and 文档: the bot's name in a capsule, coloured as the bot's monogram.
enum BotTag {
    /// The name a `botId` shows as a tag: nil for Alfred's items and for an id not in `bots` (a bot the app has not
    /// loaded yet shows no tag rather than a raw id).
    static func name(of botId: String?, in bots: [Bot]) -> String? {
        guard !Bot.isAlfred(botId), let botId else { return nil }
        return bots.first { $0.id == botId }?.name
    }
}

/// The capsule that shows a bot's name next to an item.
struct BotTagView: View {
    let name: String
    let id: String

    var body: some View {
        Text(name)
            .font(.caption2)
            .foregroundStyle(BotMonogram.color(of: id))
            .lineLimit(1)
            .truncationMode(.tail)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .overlay(Capsule().stroke(BotMonogram.color(of: id).opacity(0.6), lineWidth: 0.5))
    }
}

/// A place the 对话 tab's stack can push: a chat, by its id (`Bot.alfredId` for Alfred's).
struct ChatRoute: Hashable {
    let chatId: String

    static let alfred = ChatRoute(chatId: Bot.alfredId)

    /// The `botId` a chat view takes: nil for Alfred's.
    var botId: String? {
        Bot.isAlfred(chatId) ? nil : chatId
    }
}
