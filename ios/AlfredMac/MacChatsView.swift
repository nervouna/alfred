import AlfredAppCore
import AlfredKit
import SwiftUI

/// The main window: the chats in a sidebar, the selected one beside it.
struct MacChatsView: View {
    let model: AppModel
    @Bindable var selection: ChatSelectionState

    private var chatIds: [String] { ChatSelection.chatIds(botIds: model.bots.map(\.id)) }
    private var current: SidebarItem { selection.item.resolved(chatIds: chatIds) }

    /// What the owner typed in the sidebar's field. While it holds a word, results take the place of the sidebar's lists.
    @State private var query = ""
    /// The result the arrow keys are on, by `ChatSearchResult.id`. It is not the sidebar's selection, which stays the item
    /// the detail shows.
    @State private var highlighted: String?
    @FocusState private var isSearchFocused: Bool

    var body: some View {
        NavigationSplitView {
            sidebar
            .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
        } detail: {
            detail
                // A new item is a new view: its scroll position and focus start over.
                .id(current)
        }
        .searchable(text: $query, placement: .sidebar, prompt: "搜索对话")
        .searchFocused($isSearchFocused)
        // `searchable` brings no ⌘F of its own on the Mac.
        .onChange(of: selection.searchRequests) { isSearchFocused = true }
        .frame(minWidth: 720, minHeight: 480)
        // The model decides by its tab (unread counts, banners): keep it on what the sidebar shows.
        .onChange(of: current, initial: true) { model.selectedTab = current.tab }
    }

    @ViewBuilder
    private var sidebar: some View {
        if MacSearch.isSearching(query) {
            let results = model.searchChats(query)
            List(selection: $highlighted) {
                ForEach(results) { result in
                    MacSearchResultRow(model: model, result: result)
                        .tag(result.id)
                        .contentShape(.rect)
                        // A click chooses at once, and again each time: a selection would not change the second time.
                        .onTapGesture {
                            highlighted = result.id
                            open(result)
                        }
                        .accessibilityIdentifier("chats.result." + result.chatId + "." + result.itemId)
                }
            }
            // Return chooses the result the arrow keys are on.
            .onKeyPress(.return) {
                let id = MacSearch.chosen(highlighted: highlighted, listed: results.map(\.id))
                guard let result = results.first(where: { $0.id == id }) else { return .ignored }
                open(result)
                return .handled
            }
            // The field clears itself on Escape only while the cursor is in it.
            .onKeyPress(.escape) {
                query = ""
                return .handled
            }
            .overlay {
                if results.isEmpty { ContentUnavailableView.search(text: query) }
            }
        } else {
            chatList
        }
    }

    /// Shows the result's chat in the detail, scrolled to its item. The query and the results stay. A chat that is not
    /// listed any more (its bot went meanwhile) opens nothing.
    private func open(_ result: ChatSearchResult) {
        guard let item = MacSearch.item(forChat: result.chatId, chatIds: chatIds) else { return }
        selection.item = item
        // A new request each time, so choosing the same result again scrolls again.
        model.openChat(for: result)
    }

    private var chatList: some View {
        List(selection: Binding(get: { current }, set: { selection.item = $0 ?? .alfred })) {
            Section {
                ForEach(chatIds, id: \.self) { chatId in
                    MacChatRow(model: model, chatId: chatId)
                        .tag(SidebarItem.chat(chatId))
                        .accessibilityIdentifier("chats.row." + chatId)
                }
            }
            Section {
                Label("任务", systemImage: "checklist")
                    .tag(SidebarItem.tasks)
                    .accessibilityIdentifier("sidebar.tasks")
                Label("文档", systemImage: "doc.text")
                    .tag(SidebarItem.documents)
                    .accessibilityIdentifier("sidebar.documents")
            }
        }
    }

    @ViewBuilder
    private var detail: some View {
        switch current {
        case let .chat(chatId):
            MacChatView(model: model, botId: Bot.isAlfred(chatId) ? nil : chatId)
        case .tasks:
            MacTasksView()
        case .documents:
            MacDocumentsView()
        }
    }
}

/// A message that matches the search: its chat's avatar and name, its date, and the line around the words.
private struct MacSearchResultRow: View {
    let model: AppModel
    let result: ChatSearchResult

    private var name: String {
        Bot.isAlfred(result.chatId) ? "Alfred" : (model.bots.first { $0.id == result.chatId }?.name ?? result.chatId)
    }

    var body: some View {
        HStack(spacing: 10) {
            MacChatAvatar(model: model, chatId: result.chatId)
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
    }
}

/// A chat's picture: Alfred's person, or a bot's monogram.
private struct MacChatAvatar: View {
    let model: AppModel
    let chatId: String

    @ViewBuilder
    var body: some View {
        if let bot = model.bots.first(where: { $0.id == chatId }) {
            BotMonogram(name: bot.name, id: bot.id, diameter: 40)
        } else {
            Image(systemName: "person.fill")
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .background(Color(red: 0.08, green: 0.14, blue: 0.30), in: .circle)
        }
    }
}

private struct MacChatRow: View {
    let model: AppModel
    let chatId: String

    private var botId: String? { Bot.isAlfred(chatId) ? nil : chatId }

    private var name: String {
        botId == nil ? "Alfred" : (model.bots.first { $0.id == chatId }?.name ?? chatId)
    }

    var body: some View {
        let last = model.chats.lastMessage(botId: botId)
        let unread = model.unreadCount(botId: botId)
        HStack(spacing: 10) {
            MacChatAvatar(model: model, chatId: chatId)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(name)
                        .font(.headline)
                        .lineLimit(1)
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
                    Spacer(minLength: 8)
                    if unread > 0 {
                        Text("\(unread)")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Color.accentColor, in: .capsule)
                            .accessibilityIdentifier("chats.unread." + chatId)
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
