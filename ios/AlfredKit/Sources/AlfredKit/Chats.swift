import Foundation

/// Alfred's chat and every bot's, folded from one event stream: one `Timeline` per chat, the bots oldest created
/// first, and one resume point for the stream. `apply` takes stored and live events, as `Timeline.apply` does.
public struct Chats: Hashable, Sendable {
    /// Alfred's chat. It always exists.
    public private(set) var alfred = Timeline()
    /// Each bot's chat by bot id, created on the first object seen for that bot.
    private var botTimelines: [String: Timeline] = [:]
    /// The bots, oldest created first.
    public private(set) var bots: [Bot] = []
    /// The id of the last stored event applied: where the stream resumes.
    public private(set) var lastEventId: Int64 = 0
    /// The chat each run belongs to, by run id, learned from the objects that name the run.
    private var runChats: [String: String] = [:]

    public init() {}

    /// The runs of every chat, by run id.
    public var runs: [String: Run] {
        botTimelines.values.reduce(into: alfred.runs) { $0.merge($1.runs) { first, _ in first } }
    }

    /// Every chat's timeline: Alfred's, then the bots' whose chats have been seen.
    public var timelines: [Timeline] {
        [alfred] + botTimelines.values
    }

    /// The chat a `botId` names (nil and `"alfred"` are Alfred's), or nil for a bot whose chat has not been seen.
    public func timeline(botId: String?) -> Timeline? {
        let chat = Bot.chatId(of: botId)
        return chat == Bot.alfredId ? alfred : botTimelines[chat]
    }

    /// The last stored message of a chat.
    public func lastMessage(botId: String?) -> Message? {
        timeline(botId: botId)?.messages.last
    }

    /// The outbound messages of a chat stored after the event `eventId`.
    public func unread(botId: String?, after eventId: Int64) -> Int {
        timeline(botId: botId)?.outboundCount(after: eventId) ?? 0
    }

    public mutating func apply(_ event: StreamEvent) {
        switch event {
        case let .event(stored):
            guard stored.id > lastEventId else { return }
            lastEventId = stored.id
            applyStored(stored)
        case let .live(live):
            applyLive(live)
        }
    }

    /// Shows the owner's message in its chat before the server has it.
    public mutating func addPending(botId: String?, clientId: String, text: String, files: [FileRef] = [], input: InputKind? = nil) {
        update(Bot.chatId(of: botId), resumingAfter: lastEventId) {
            $0.addPending(clientId: clientId, text: text, files: files, input: input)
        }
    }

    /// Takes the bots of a `GET /api/bots` read. A bot the events have already changed to a newer version keeps it.
    public mutating func setBots(_ list: BotList) {
        for bot in list.bots {
            upsertBot(bot)
        }
    }

    private mutating func applyStored(_ stored: Event) {
        switch stored.payload {
        case let .botUpdated(bot):
            upsertBot(bot)
            alfred.apply(.event(stored))
        case let .messageCreated(message):
            routeStored(stored, botId: message.botId, runId: message.runId)
        case let .runUpdated(run):
            routeStored(stored, botId: run.botId, runId: run.id)
        case let .questionAsked(asked):
            routeStored(stored, botId: asked.botId, runId: asked.runId)
        case let .questionAnswered(answered):
            routeStored(stored, botId: answered.botId, runId: answered.runId)
        case .taskUpdated, .ideaUpdated, .settingsUpdated, .documentUpdated, .documentRemoved, .annotationUpdated,
             .computerAccess, .computerExec, .unknown:
            // Tasks, ideas, settings, documents and unknown events are not part of any chat. Alfred's timeline still
            // takes them as it always did: they move its resume point and change nothing else.
            alfred.apply(.event(stored))
        }
    }

    /// What a live event changed: the chat and the run it is about, and whether it created the chat's timeline.
    public struct LiveChange: Hashable, Sendable {
        public let chat: String
        public let runId: String
        public let createdChat: Bool
    }

    /// Applies a live event, and tells what it changed; nil when it changed nothing. A live event touches only a
    /// draft or a step, so a caller that tells views about changes can tell them apart from a stored event's.
    @discardableResult
    public mutating func applyLive(_ live: LiveEvent) -> LiveChange? {
        switch live.payload {
        case let .messageDelta(runId, _, _, botId):
            let chat = Bot.chatId(of: botId)
            runChats[runId] = chat
            let created = chat != Bot.alfredId && botTimelines[chat] == nil
            update(chat, resumingAfter: lastEventId) { $0.apply(.live(live)) }
            return LiveChange(chat: chat, runId: runId, createdChat: created)
        case let .runStep(runId, _):
            // A step names only its run, so it goes to the chat that run belongs to; a run no chat has seen is dropped.
            guard let chat = runChats[runId] else { return nil }
            update(chat, resumingAfter: lastEventId) { $0.apply(.live(live)) }
            return LiveChange(chat: chat, runId: runId, createdChat: false)
        case .unknown:
            return nil
        }
    }

    /// Sends a stored event of one chat to that chat's timeline, creating the timeline on first sight so that the
    /// event itself is applied.
    private mutating func routeStored(_ stored: Event, botId: String?, runId: String?) {
        let chat = Bot.chatId(of: botId)
        if let runId {
            runChats[runId] = chat
        }
        update(chat, resumingAfter: stored.id - 1) { $0.apply(.event(stored)) }
    }

    /// Runs `body` on a chat's timeline. A bot's timeline that does not exist yet is created resuming after
    /// `eventId`.
    private mutating func update(_ chat: String, resumingAfter eventId: Int64, _ body: (inout Timeline) -> Void) {
        if chat == Bot.alfredId {
            body(&alfred)
            return
        }
        // In place: a copy of the timeline taken out of the dictionary would make the first write to each of its
        // collections copy it, a draft's text included.
        body(&botTimelines[chat, default: Timeline(botId: chat, lastEventId: eventId)])
    }

    /// A known bot is replaced when the new version is not older; a new bot goes in creation order.
    private mutating func upsertBot(_ bot: Bot) {
        if let index = bots.firstIndex(where: { $0.id == bot.id }) {
            if bot.updatedAt >= bots[index].updatedAt {
                bots[index] = bot
            }
        } else {
            let index = bots.firstIndex { $0.createdAt > bot.createdAt } ?? bots.count
            bots.insert(bot, at: index)
        }
    }
}
