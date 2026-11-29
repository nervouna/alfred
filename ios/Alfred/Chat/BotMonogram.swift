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

/// A place the 对话 tab's stack can push: a chat, by its id (`Bot.alfredId` for Alfred's).
struct ChatRoute: Hashable {
    let chatId: String

    static let alfred = ChatRoute(chatId: Bot.alfredId)

    /// The `botId` a chat view takes: nil for Alfred's.
    var botId: String? {
        Bot.isAlfred(chatId) ? nil : chatId
    }
}
