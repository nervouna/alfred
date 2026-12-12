import AlfredAppCore
import AlfredKit
import SwiftUI

/// The 对话 tab: a navigation stack whose root lists Alfred's chat and, when there are bots, one row 「Bots」 that pushes
/// the list of their chats, and which pushes the chat the owner taps. The stack's path is the model's (`chatPath`), so that a tapped notification can push a chat.
struct ChatsTab: View {
    @Bindable var model: AppModel

    var body: some View {
        NavigationStack(path: $model.chatPath) {
            ChatList(model: model)
            .navigationDestination(for: ChatRoute.self) { route in
                if route.isBotsList {
                    BotsList(model: model)
                } else {
                    ChatView(model: model, botId: route.botId, canGoBack: true)
                }
            }
        }
    }
}

/// The chats: Alfred's, then the 「Bots」 row when there are bots. A query in the search field puts the messages that match
/// it in their place, from every chat, the bots' included.
private struct ChatList: View {
    let model: AppModel
    @State private var query = ""

    var body: some View {
        let isSearching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let results = isSearching ? model.searchChats(query) : []
        List {
            if isSearching {
                ForEach(results) { result in
                    Button {
                        model.openChat(for: result)
                    } label: {
                        SearchResultRow(model: model, result: result)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("chats.result." + result.chatId + "." + result.itemId)
                }
            } else {
                NavigationLink(value: ChatRoute.alfred) {
                    ChatRow(model: model, route: .alfred)
                }
                .accessibilityIdentifier("chats.row.alfred")
                if !model.bots.isEmpty {
                    NavigationLink(value: ChatRoute.bots) {
                        BotsRow(unread: model.botsUnreadCount)
                    }
                    .accessibilityIdentifier("chats.bots")
                }
            }
        }
        .listStyle(.plain)
        .overlay {
            if isSearching, results.isEmpty {
                ContentUnavailableView.search(text: query)
            }
        }
        .searchable(text: $query, prompt: "搜索对话")
        .searchToolbarBehavior(.minimize)
        .navigationTitle("对话")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// The bots' chats, one row each in the order of `bots`.
private struct BotsList: View {
    let model: AppModel

    var body: some View {
        List {
            ForEach(model.bots.map { ChatRoute(chatId: $0.id) }, id: \.chatId) { route in
                NavigationLink(value: route) {
                    ChatRow(model: model, route: route)
                }
                .accessibilityIdentifier("chats.row." + route.chatId)
            }
        }
        .listStyle(.plain)
        .navigationTitle("Bots")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// The row that opens the bots' list, with the bots' unread messages together.
private struct BotsRow: View {
    let unread: Int

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "person.2.fill")
                .foregroundStyle(.white)
                .frame(width: 48, height: 48)
                .background(Color.accentColor, in: .circle)
            Text("Bots")
                .font(.headline)
            Spacer(minLength: 8)
            if unread > 0 {
                UnreadBadge(count: unread)
                    .accessibilityIdentifier("chats.bots.unread")
            }
        }
        .padding(.vertical, 4)
    }
}

private struct UnreadBadge: View {
    let count: Int

    var body: some View {
        Text("\(count)")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Color.accentColor, in: .capsule)
    }
}

/// A message that matches the search: its chat's avatar and name, its date, and the line around the words.
private struct SearchResultRow: View {
    let model: AppModel
    let result: ChatSearchResult

    private var name: String {
        Bot.isAlfred(result.chatId) ? "Alfred" : (model.bots.first { $0.id == result.chatId }?.name ?? result.chatId)
    }

    var body: some View {
        HStack(spacing: 12) {
            ChatAvatar(model: model, route: ChatRoute(chatId: result.chatId))
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(name)
                        .font(.headline)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    SearchResultText.date(result.at)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Text(SearchResultText.highlighted(result.snippet))
                    .font(.subheadline)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 4)
        .contentShape(.rect)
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
            ChatAvatar(model: model, route: route)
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
                        UnreadBadge(count: unread)
                            .accessibilityIdentifier("chats.unread." + route.chatId)
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }

    /// The first non-empty line of a message, or the name of its first file.
    private static func firstLine(of message: Message) -> String {
        let line = message.text.split(whereSeparator: \.isNewline).first.map(String.init)
        return line ?? message.files.first.map { URL(filePath: $0.path).lastPathComponent } ?? " "
    }
}

/// A chat's picture: Alfred's portrait, or a bot's monogram.
private struct ChatAvatar: View {
    let model: AppModel
    let route: ChatRoute

    @ViewBuilder
    var body: some View {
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
}
