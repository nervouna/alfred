import AlfredAppCore
import AlfredKit
import SwiftUI

/// A bot's page, pushed from its chat's header: its monogram and name, its description, then its settings read-only. It
/// has no edit control: a bot changes through Alfred's proposal card.
///
/// The bot is read from `AppModel.bots` at each display, so a `bot.updated` that arrives while the page is open shows the
/// new values. A bot that has left the list keeps the last values the page had.
struct BotPage: View {
    @Environment(AppModel.self) private var model
    let botId: String
    @State private var shown: Bot

    init(botId: String, bot: Bot) {
        self.botId = botId
        _shown = State(initialValue: bot)
    }

    private var current: Bot? { model.bots.first { $0.id == botId } }

    var body: some View {
        let bot = current ?? shown
        List {
            Section {
                VStack(spacing: 12) {
                    BotMonogram(name: bot.name, id: bot.id, diameter: 96)
                    Text(bot.name)
                        .font(.title2.bold())
                        .accessibilityIdentifier("bot.page.name")
                    if !bot.description.isEmpty {
                        Text(bot.description)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
            }
            Section {
                LabeledContent("模型", value: bot.model.rawValue)
                    .accessibilityIdentifier("bot.page.model")
                LabeledContent("每次运行上限", value: TaskPresentation.cap(bot.runBudgetUsd))
                    .accessibilityIdentifier("bot.page.budget")
                LabeledContent("工具", value: bot.tools.isEmpty ? "无" : bot.tools.joined(separator: "、"))
                    .accessibilityIdentifier("bot.page.tools")
            }
            let watchers = model.watcherCatalog.watchers(ofBot: botId)
            if !watchers.isEmpty {
                Section {
                    WatcherRows(watchers: watchers)
                } header: {
                    Text("监视器")
                        .accessibilityIdentifier("bot.page.watchers")
                }
            }
            Section("指令") {
                MarkdownBlocksView(blocks: MarkdownDocument.blocks(from: bot.instructions))
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("bot.page.instructions")
            }
        }
        .navigationTitle(bot.name)
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("bot.page")
        .onChange(of: current) { _, latest in
            if let latest { shown = latest }
        }
    }
}
