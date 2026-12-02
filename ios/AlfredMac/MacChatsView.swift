import AlfredAppCore
import AlfredKit
import SwiftUI

/// The main window: the chats in a sidebar, the selected one beside it.
struct MacChatsView: View {
    let model: AppModel
    @Bindable var selection: ChatSelectionState

    private var chatIds: [String] { ChatSelection.chatIds(botIds: model.bots.map(\.id)) }
    private var current: SidebarItem { selection.item.resolved(chatIds: chatIds) }

    var body: some View {
        NavigationSplitView {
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
            .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
        } detail: {
            detail
                // A new item is a new view: its scroll position and focus start over.
                .id(current)
        }
        .frame(minWidth: 720, minHeight: 480)
        // The model decides by its tab (unread counts, banners): keep it on what the sidebar shows.
        .onChange(of: current, initial: true) { model.selectedTab = current.tab }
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
            avatar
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

    @ViewBuilder
    private var avatar: some View {
        if let bot = model.bots.first(where: { $0.id == chatId }) {
            BotMonogram(name: bot.name, id: bot.id, diameter: 40)
        } else {
            Image(systemName: "person.fill")
                .foregroundStyle(.white)
                .frame(width: 40, height: 40)
                .background(Color(red: 0.08, green: 0.14, blue: 0.30), in: .circle)
        }
    }

    /// The first non-empty line of a message, or the name of its first file.
    private static func firstLine(of message: Message) -> String {
        let line = message.text.split(whereSeparator: \.isNewline).first.map(String.init)
        return line ?? message.files.first.map { URL(filePath: $0.path).lastPathComponent } ?? " "
    }
}
