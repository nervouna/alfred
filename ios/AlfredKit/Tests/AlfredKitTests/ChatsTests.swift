import AlfredKit
import Foundation
import XCTest

final class ChatsTests: XCTestCase {
    private func decode(_ json: String) throws -> StreamEvent {
        try JSONDecoder().decode(StreamEvent.self, from: Data(json.utf8))
    }

    /// A stored outbound message of a chat (nil `botId` is Alfred's).
    private func outbound(_ id: Int, messageId: String, botId: String?, runId: String? = nil) throws -> StreamEvent {
        let bot = botId.map { #""botId":"\#($0)","# } ?? ""
        let run = runId.map { #","runId":"\#($0)""# } ?? ""
        return try decode(#"{"id":\#(id),"at":"2026-11-28T03:10:00.000Z","type":"message.created","data":{\#(bot)"id":"\#(messageId)","channel":"app","direction":"out","text":"简报好了","files":[],"at":"2026-11-28T03:10:00.000Z"\#(run)}}"#)
    }

    /// A stored inbound message of bot x.
    private func inbound(_ id: Int, messageId: String) throws -> StreamEvent {
        try decode(#"{"id":\#(id),"at":"2026-11-28T03:05:00.000Z","type":"message.created","data":{"id":"\#(messageId)","botId":"x","channel":"app","direction":"in","text":"再看一次","files":[],"at":"2026-11-28T03:05:00.000Z"}}"#)
    }

    /// A stored `bot.updated` event for a bot with the given id, name and timestamps.
    private func botUpdated(_ id: Int, bot: String, name: String, createdAt: String, updatedAt: String) throws -> StreamEvent {
        try decode(#"{"id":\#(id),"at":"\#(updatedAt)","type":"bot.updated","data":{"id":"\#(bot)","name":"\#(name)","description":"d","instructions":"i","model":"haiku","runBudgetUsd":1,"tools":[],"createdAt":"\#(createdAt)","updatedAt":"\#(updatedAt)"}}"#)
    }

    /// The events of bot x's first exchange: its message, its run, a question the run asks, and the answer.
    private func botExchange() throws -> [StreamEvent] {
        [
            try streamEvent("events/message-created-bot-in.json"),
            try streamEvent("events/run-updated-bot.json"),
            try streamEvent("events/question-asked-bot.json"),
            try decode(#"{"id":35,"at":"2026-11-28T03:00:30.000Z","type":"question.answered","data":{"id":"q-5c1e90d2","botId":"x","runId":"m8d2qw","answers":{"简报按什么顺序排？":"按主题"}}}"#),
        ]
    }

    // MARK: Routing

    func testEventsWithoutABotIDAndWithAlfredLandInAlfredsChat() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-app-in.json"))
        chats.apply(try outbound(2, messageId: "m1002", botId: "alfred"))

        XCTAssertEqual(chats.timeline(botId: nil)?.messages.map(\.id), ["m1001", "m1002"])
        XCTAssertEqual(chats.timeline(botId: "alfred")?.messages.map(\.id), ["m1001", "m1002"])
        XCTAssertNil(chats.timeline(botId: "x"), "no bot has been seen yet")
        XCTAssertEqual(chats.bots, [])
    }

    func testABotsMessageRunQuestionsAndDeltaLandInItsChatOnly() throws {
        var chats = Chats()
        for event in try botExchange() {
            chats.apply(event)
        }
        chats.apply(try streamEvent("live/message-delta-bot.json"))

        let bot = try XCTUnwrap(chats.timeline(botId: "x"))
        XCTAssertEqual(bot.messages.map(\.id), ["m2001"])
        XCTAssertEqual(bot.runs.keys.sorted(), ["m8d2qw"])
        XCTAssertEqual(bot.questions.map(\.id), ["q-5c1e90d2"])
        XCTAssertEqual(bot.questions.first?.state, .answered(["简报按什么顺序排？": "按主题"]))
        XCTAssertEqual(bot.drafts["m8d2qw"]?.text, "我先读一下关注列表。")

        let alfred = try XCTUnwrap(chats.timeline(botId: nil))
        XCTAssertEqual(alfred.messages, [])
        XCTAssertEqual(alfred.runs, [:])
        XCTAssertEqual(alfred.questions, [])
        XCTAssertEqual(alfred.drafts, [:])
        XCTAssertEqual(chats.lastEventId, 35)
    }

    func testTimelinesHoldsAlfredsAndEveryBotsChat() throws {
        var chats = Chats()
        XCTAssertEqual(chats.timelines.map(\.botId), ["alfred"])
        for event in try botExchange() {
            chats.apply(event)
        }
        XCTAssertEqual(chats.timelines.map(\.botId).sorted(), ["alfred", "x"])
    }

    func testRunsHoldsTheRunsOfEveryChat() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/run-updated-bot.json"))
        chats.apply(try outbound(2, messageId: "m1002", botId: nil, runId: "r-alfred"))
        XCTAssertEqual(chats.runs.keys.sorted(), ["m8d2qw"], "a message does not make a run")

        let alfredRun = try decode(#"{"id":40,"at":"2026-11-28T03:00:00.000Z","type":"run.updated","data":{"id":"r-alfred","kind":"task","status":"running","title":"t","model":"claude-haiku-4-5","startedAt":"2026-11-28T03:00:00.000Z","costUsd":0,"files":[]}}"#)
        chats.apply(alfredRun)
        XCTAssertEqual(chats.runs.keys.sorted(), ["m8d2qw", "r-alfred"])
        XCTAssertEqual(chats.runs["m8d2qw"], chats.timeline(botId: "x")?.runs["m8d2qw"])
        XCTAssertEqual(chats.runs["r-alfred"], chats.alfred.runs["r-alfred"])
    }

    func testReplayingTheSameEventsChangesNothing() throws {
        let events = try botExchange() + [try streamEvent("events/bot-updated.json")]
        var once = Chats()
        for event in events {
            once.apply(event)
        }
        var twice = once
        for event in events {
            twice.apply(event)
        }
        XCTAssertEqual(twice, once)
        XCTAssertEqual(twice.lastEventId, 35)
    }

    func testAnIgnoredStoredEventMovesTheResumePointOnly() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-app-in.json"))
        let before = chats

        chats.apply(try streamEvent("events/task-updated-bot.json"))
        XCTAssertNil(chats.timeline(botId: "x"), "a task is not part of a chat")
        XCTAssertEqual(chats.timeline(botId: nil)?.messages, before.timeline(botId: nil)?.messages)
        XCTAssertEqual(chats.timeline(botId: nil)?.lastEventId, 33, "Alfred's timeline moves its resume point past it, as a lone Timeline does")
        XCTAssertEqual(chats.bots, [])
        XCTAssertEqual(chats.lastEventId, 33)
    }

    func testABotsFirstEventCreatesItsTimelineAndIsApplied() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-app-in.json"))
        chats.apply(try streamEvent("events/message-created-bot-in.json"))

        let bot = try XCTUnwrap(chats.timeline(botId: "x"))
        XCTAssertEqual(bot.messages.map(\.id), ["m2001"])
        XCTAssertEqual(bot.lastEventId, 31, "the event moved its timeline's resume point after it was applied")
        XCTAssertEqual(chats.timeline(botId: nil)?.messages.map(\.id), ["m1001"])
    }

    func testAPendingMessageOfABotClearsWhenItsEchoArrives() throws {
        var chats = Chats()
        chats.addPending(botId: "x", clientId: "c-x-3d81", text: "看一下今天关注列表里的新动态")
        chats.addPending(botId: nil, clientId: "c-a", text: "你好")
        XCTAssertEqual(chats.timeline(botId: "x")?.pending.map(\.clientId), ["c-x-3d81"])
        XCTAssertEqual(chats.timeline(botId: nil)?.pending.map(\.clientId), ["c-a"])

        chats.apply(try streamEvent("events/message-created-bot-in.json"))
        XCTAssertEqual(chats.timeline(botId: "x")?.pending, [])
        XCTAssertEqual(chats.timeline(botId: nil)?.pending.map(\.clientId), ["c-a"])
    }

    func testARunStepShowsInTheChatOfItsRunOnly() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-bot-in.json"))
        chats.apply(try streamEvent("events/run-updated-bot.json"))
        let step = try decode(#"{"at":"2026-11-28T03:00:20.000Z","type":"run.step","data":{"runId":"m8d2qw","step":{"at":"2026-11-28T03:00:20.000Z","tool":"WebFetch","detail":"https://example.com/feed"}}}"#)
        chats.apply(step)

        XCTAssertEqual(chats.timeline(botId: "x")?.latestStep["m8d2qw"]?.tool, "WebFetch")
        XCTAssertEqual(chats.timeline(botId: nil)?.latestStep, [:])
    }

    func testARunStepOfAnUnknownRunChangesNothing() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-bot-in.json"))
        chats.apply(try streamEvent("events/message-created-app-in.json"))
        let before = chats

        chats.apply(try streamEvent("live/run-step.json"))
        XCTAssertEqual(chats, before)
    }

    // MARK: Bots

    func testBotUpdatedAddsAndReplacesBotsInOrder() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/bot-updated.json"))
        XCTAssertEqual(chats.bots.map(\.id), ["x"])

        chats.apply(try botUpdated(31, bot: "a", name: "A", createdAt: "2026-11-28T03:00:00.000Z", updatedAt: "2026-11-28T03:00:00.000Z"))
        chats.apply(try botUpdated(32, bot: "b", name: "B", createdAt: "2026-11-28T01:00:00.000Z", updatedAt: "2026-11-28T01:00:00.000Z"))
        XCTAssertEqual(chats.bots.map(\.id), ["b", "x", "a"], "oldest created first")

        chats.apply(try botUpdated(33, bot: "x", name: "X2", createdAt: "2026-11-28T02:00:00.000Z", updatedAt: "2026-11-28T04:00:00.000Z"))
        XCTAssertEqual(chats.bots.map(\.id), ["b", "x", "a"])
        XCTAssertEqual(chats.bots.map(\.name), ["B", "X2", "A"])

        chats.apply(try botUpdated(34, bot: "x", name: "X3", createdAt: "2026-11-28T02:00:00.000Z", updatedAt: "2026-11-28T03:30:00.000Z"))
        XCTAssertEqual(chats.bots.map(\.name), ["B", "X2", "A"], "an older updatedAt does not replace")
        XCTAssertEqual(chats.lastEventId, 34)
    }

    func testSetBotsTakesTheListAndKeepsANewerBot() throws {
        var chats = Chats()
        let list = try JSONDecoder().decode(BotList.self, from: fixture("responses/bot-list.json"))
        chats.setBots(list)
        XCTAssertEqual(chats.bots.map(\.id), ["x"])

        chats.apply(try botUpdated(30, bot: "x", name: "X2", createdAt: "2026-11-28T02:00:00.000Z", updatedAt: "2026-11-28T05:00:00.000Z"))
        chats.setBots(list)
        XCTAssertEqual(chats.bots.map(\.name), ["X2"], "a list read before the event does not undo it")
    }

    func testABotWithoutItsListStillHasItsTimeline() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-bot-in.json"))
        chats.setBots(try JSONDecoder().decode(BotList.self, from: Data(#"{"bots":[]}"#.utf8)))
        XCTAssertEqual(chats.timeline(botId: "x")?.messages.map(\.id), ["m2001"])
    }

    // MARK: Chat list

    func testLastMessageIsTheLatestStoredMessageOfTheChat() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-app-in.json"))
        chats.apply(try streamEvent("events/message-created-bot-in.json"))
        chats.apply(try outbound(40, messageId: "m2002", botId: "x", runId: "m8d2qw"))

        XCTAssertEqual(chats.lastMessage(botId: "x")?.id, "m2002")
        XCTAssertEqual(chats.lastMessage(botId: nil)?.id, "m1001")
        XCTAssertNil(chats.lastMessage(botId: "y"))
    }

    func testUnreadCountsTheOutboundMessagesAfterAGivenEvent() throws {
        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-bot-in.json"))
        chats.apply(try outbound(40, messageId: "m2002", botId: "x"))
        chats.apply(try inbound(41, messageId: "m2003"))
        chats.apply(try outbound(42, messageId: "m2004", botId: "x"))

        XCTAssertEqual(chats.unread(botId: "x", after: 0), 2)
        XCTAssertEqual(chats.unread(botId: "x", after: 40), 1)
        XCTAssertEqual(chats.unread(botId: "x", after: 42), 0)
        XCTAssertEqual(chats.unread(botId: "y", after: 0), 0)
        XCTAssertEqual(chats.unread(botId: nil, after: 0), 0)
    }
}
