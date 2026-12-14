import AlfredAppCore
import AlfredKit
import Foundation
import os

/// What the chat's list derives from the chats, kept for as long as what it is derived from holds, so that a body pass the
/// list makes for any other reason (a live event that changed a reply, the list's own state) does not walk the whole
/// history again. Two layers:
///
/// - the history: the timeline's items, the pacing keys of Alfred's replies and who each row is from, keyed on the chat,
///   the model's `chatsRevision` (which a delta does not change) and the task catalog;
/// - the rows: the history's items with the draft parts after them and what shows now, keyed on the history, the live
///   replies, the pacing's revision, the time and the typing bubble's held steps.
///
/// It is a reference type held in `@State`: it is not observed, and filling it in a body pass changes no state.
@MainActor
final class ChatContentCache {
    private struct HistoryKey: Equatable {
        let botId: String
        let revision: Int
        let tasks: TaskCatalog
    }

    private struct History {
        let items: [TimelineItem]
        let keys: ReplyKeys
        /// Who each item is from.
        let senders: [RowSender]
        let openQuestions: Int
        let pending: Int
    }

    private struct ContentKey: Equatable {
        let history: HistoryKey
        let live: [AppModel.LiveReply]
        let pacing: Int
        let heldSteps: [String]
    }

    private var historyKey: HistoryKey?
    private var history: History?
    private var contentKey: ContentKey?
    /// The times the kept content holds for: from the time it was built at until the next bubble comes due. The time
    /// changes the rows only through what has shown (`ReplyPacing.shows`, `isWaiting`), which changes at those moments.
    private var contentFrom = Date.distantPast
    private var contentUntil: Date?
    private var cached: ListContent?

    /// How many times each layer has been built, for the tests and for Instruments.
    private(set) var historyBuilds = 0
    private(set) var contentBuilds = 0

    private static let signposter = OSSignposter(subsystem: "io.damao.alfred", category: "chat")

    private func history(_ model: AppModel, _ botId: String?) -> History {
        let key = HistoryKey(botId: Bot.chatId(of: botId), revision: model.chatsRevision, tasks: model.taskCatalog)
        if key == historyKey, let history { return history }
        let state = Self.signposter.beginInterval("history")
        defer { Self.signposter.endInterval("history", state) }
        historyBuilds += 1
        let timeline = model.timeline(botId: botId)
        let items = timeline.items
        let built = History(
            items: items,
            keys: ReplyKeys(timeline.messages),
            senders: items.map { Self.sender(of: $0, in: model) },
            openQuestions: timeline.questions.count { $0.state == .open },
            pending: timeline.pending.count
        )
        historyKey = key
        history = built
        return built
    }

    func replyKeys(model: AppModel, botId: String?) -> ReplyKeys {
        history(model, botId).keys
    }

    func openQuestionCount(model: AppModel, botId: String?) -> Int {
        history(model, botId).openQuestions
    }

    /// Who an item of the timeline is from. A message under a task's label starts a group of its own.
    private static func sender(of item: TimelineItem, in model: AppModel) -> RowSender {
        switch item {
        case let .message(message):
            if model.taskLabel(for: message) != nil { return .other }
            return message.direction == .inbound ? .owner : .alfred
        case .question:
            return .other
        }
    }

    /// What the list shows at `time`: the timeline without Alfred's messages still being typed, the parts of the drafts
    /// that have shown, and whether Alfred is typing.
    func content(
        model: AppModel,
        botId: String?,
        live: [AppModel.LiveReply],
        pacing: ReplyPacing,
        heldSteps: [String],
        at time: Date
    ) -> ListContent {
        let history = history(model, botId)
        guard let historyKey else { preconditionFailure("the history was just built") }
        let key = ContentKey(history: historyKey, live: live, pacing: pacing.revision, heldSteps: heldSteps)
        if key == contentKey, let cached, time >= contentFrom, contentUntil.map({ time < $0 }) ?? true { return cached }
        let state = Self.signposter.beginInterval("content")
        defer { Self.signposter.endInterval("content", state) }
        contentBuilds += 1
        let built = Self.build(history, live: live, pacing: pacing, heldSteps: heldSteps, at: time)
        contentKey = key
        contentFrom = time
        contentUntil = pacing.nextShow(after: time)
        cached = built
        return built
    }

    private static func build(_ history: History, live: [AppModel.LiveReply], pacing: ReplyPacing, heldSteps: [String], at time: Date) -> ListContent {
        let replies = history.keys
        var hidden = false
        var paced = 0
        // Each draft's parts after the run's stored messages, with those the draft no longer holds (a stored message took
        // it away) until their own messages land.
        var drafts: [(reply: AppModel.LiveReply, offset: Int, texts: [String])] = []
        for reply in live {
            let offset = replies.counts[reply.runId] ?? 0
            var texts: [String] = []
            while let text = texts.count < reply.parts.count
                ? reply.parts[texts.count]
                : pacing.draftText(ReplyPacing.Key(runId: reply.runId, index: offset + texts.count)) {
                texts.append(text)
            }
            drafts.append((reply, offset, texts))
        }
        var rows: [ListRow] = []
        var senders = history.senders
        rows.reserveCapacity(history.items.count + 4)
        for item in history.items {
            guard case let .message(message) = item, let key = replies.keys[message.id] else {
                rows.append(.item(item, id: item.id, isShown: true))
                continue
            }
            let isShown = pacing.shows(key, at: time)
            if isShown { paced += 1 } else { hidden = true }
            rows.append(.item(item, id: key.rowId, isShown: isShown))
        }
        // The draft parts, and the prefix of them that shows.
        for (reply, offset, texts) in drafts {
            for (index, text) in texts.enumerated() {
                let key = ReplyPacing.Key(runId: reply.runId, index: offset + index)
                let isShown = pacing.shows(key, at: time)
                if isShown { paced += 1 } else { hidden = true }
                rows.append(.part(text, id: key.rowId, index: index, isShown: isShown))
                senders.append(.alfred)
            }
        }
        // Alfred types until every bubble of the reply has shown: the bubble stays between them, so the list does not jump
        // as each one comes.
        let isTyping = hidden || pacing.isWaiting(at: time) || live.contains(where: \.isTyping)
        let steps = live.compactMap(\.stepText)
        return ListContent(
            rows: rows,
            indexedRows: Array(rows.enumerated()),
            senders: senders,
            shownSenders: zip(senders, rows).map { ($0, $1.isShown) },
            // A run's step under its parts when the typing bubble does not carry it.
            steps: isTyping ? [] : steps,
            isTyping: isTyping,
            typingSteps: steps.isEmpty ? heldSteps : steps,
            pending: history.pending,
            pacedRows: paced
        )
    }
}
