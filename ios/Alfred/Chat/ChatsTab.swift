import AlfredAppCore
import AlfredKit
import SwiftUI

/// The 对话 tab. With no bot it is Alfred's chat; once a bot exists it is a navigation stack whose root lists the chats
/// and which pushes the one the owner taps. The stack's path is the model's (`chatPath`), so that the first bot arriving
/// and a tapped notification can push Alfred's chat.
struct ChatsTab: View {
    @Bindable var model: AppModel

    var body: some View {
        NavigationStack(path: $model.chatPath) {
            Group {
                if model.bots.isEmpty {
                    ChatView(model: model)
                } else {
                    ChatList(model: model)
                }
            }
            .navigationDestination(for: ChatRoute.self) { route in
                ChatView(model: model, botId: route.botId, canGoBack: true)
            }
        }
    }
}

/// The chats: Alfred first, then the bots in the order of `bots`.
private struct ChatList: View {
    let model: AppModel

    var body: some View {
        List {
            ForEach([ChatRoute.alfred] + model.bots.map { ChatRoute(chatId: $0.id) }, id: \.chatId) { route in
                NavigationLink(value: route) {
                    ChatRow(model: model, route: route)
                }
                .accessibilityIdentifier("chats.row." + route.chatId)
            }
        }
        .listStyle(.plain)
        .navigationTitle("对话")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct ChatRow: View {
    let model: AppModel
    let route: ChatRoute

    private var name: String {
        route.botId == nil ? "Alfred" : (model.bots.first { $0.id == route.chatId }?.name ?? route.chatId)
    }

    var body: some View {
        let last = model.chats.lastMessage(botId: route.botId)
        let unread = model.unreadCount(botId: route.botId)
        HStack(spacing: 12) {
            avatar
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(name)
                        .font(.headline)
                        .lineLimit(1)
                        .accessibilityIdentifier("chats.name." + route.chatId)
                    Spacer(minLength: 8)
                    if let last {
                        Text(last.at, format: .dateTime.hour().minute())
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                HStack {
                    Text(last.map(Self.firstLine) ?? " ")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .accessibilityIdentifier("chats.last." + route.chatId)
                    Spacer(minLength: 8)
                    if unread > 0 {
                        Text("\(unread)")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Color.accentColor, in: .capsule)
                            .accessibilityIdentifier("chats.unread." + route.chatId)
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var avatar: some View {
        if let bot = model.bots.first(where: { $0.id == route.chatId }) {
            BotMonogram(name: bot.name, id: bot.id, diameter: 48)
        } else if case let .still(image) = AvatarResources.bundled.restingPicture() {
            Image(uiImage: image)
                .resizable()
                .scaledToFill()
                .frame(width: 48, height: 48)
                .clipShape(.circle)
        } else {
            Image(systemName: "person.fill")
                .foregroundStyle(.white)
                .frame(width: 48, height: 48)
                .background(Color(red: 0.08, green: 0.14, blue: 0.30), in: .circle)
        }
    }

    /// The first non-empty line of a message, or the name of its first file.
    private static func firstLine(of message: Message) -> String {
        let line = message.text.split(whereSeparator: \.isNewline).first.map(String.init)
        return line ?? message.files.first.map { URL(filePath: $0.path).lastPathComponent } ?? " "
    }
}
