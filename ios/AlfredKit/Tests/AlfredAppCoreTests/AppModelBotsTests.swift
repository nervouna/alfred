import AlfredKit
import Synchronization
import XCTest

@testable import AlfredAppCore

/// The app's chats: a bot's events stay out of Alfred's timeline but move the stream's resume point, its runs reach the
/// lists, and the bot list is loaded from `GET /api/bots`.
@MainActor
final class AppModelBotsTests: XCTestCase {
    private let at = "2026-11-28T03:00:00.000Z"

    /// Streams opened by the model, each kept open until the test finishes it.
    private final class Streams: Sendable {
        private let items = Mutex<[(after: Int64, continuation: AsyncStream<EventStreamUpdate>.Continuation)]>([])

        var opened: [(after: Int64, continuation: AsyncStream<EventStreamUpdate>.Continuation)] {
            items.withLock { $0 }
        }

        func open(_: AlfredClient, after lastEventId: Int64) -> AsyncStream<EventStreamUpdate> {
            AsyncStream { continuation in items.withLock { $0.append((lastEventId, continuation)) } }
        }
    }

    private func botJSON(_ id: String, name: String = "助手", updatedAt: String = "2026-11-28T02:00:00.000Z") -> String {
        #"{"id":"\#(id)","name":"\#(name)","description":"d","instructions":"i","model":"haiku","runBudgetUsd":0.5,"tools":[],"createdAt":"2026-11-28T02:00:00.000Z","updatedAt":"\#(updatedAt)"}"#
    }

    private func botList(_ bots: String...) -> StubReply {
        StubReply(chunks: [Data(#"{"bots":[\#(bots.joined(separator: ","))]}"#.utf8)])
    }

    private func makeModel(bots: [StubReply] = [StubReply(status: 404)]) throws -> (AppModel, Streams, StubServer) {
        let script = ReplyScript(bots)
        let streams = Streams()
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/bots": return script.next()
            case "/api/ping": return StubReply(status: 204)
            default: return StubReply(status: 404)
            }
        }
        let model = AppModel(store: InMemoryCredentialStore(try server.credentials()), session: server.session, openStream: streams.open)
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        return (model, streams, server)
    }

    private func botMessage(_ id: Int) throws -> StreamEvent {
        var event = TestData.messageEvent(id, id: "bm\(id)", direction: "out", text: "助手的回复", at: at)
        event["data"] = (event["data"] as? [String: Any] ?? [:]).merging(["botId": "helper"]) { $1 }
        return try TestData.streamEvent(event)
    }

    private func botRun(_ id: Int, status: String, endedAt: String? = nil) throws -> StreamEvent {
        var run = TestData.runObject("br1", status: status, startedAt: at, endedAt: endedAt)
        run["botId"] = "helper"
        run["taskId"] = "t1"
        return try TestData.streamEvent(TestData.runEvent(id, run: run, at: at))
    }

    private func botQuestion(_ id: Int) throws -> StreamEvent {
        let asked: [String: Any] = [
            "id": "q-bot", "botId": "helper", "runId": "br1",
            "questions": [[
                "question": "红还是蓝？", "header": "问题", "multiSelect": false,
                "options": [["label": "红", "description": "选 红"], ["label": "蓝", "description": "选 蓝"]],
            ]],
        ]
        return try TestData.streamEvent(["id": id, "at": at, "type": "question.asked", "data": asked])
    }

    private func start(_ model: AppModel, _ streams: Streams) async throws -> AsyncStream<EventStreamUpdate>.Continuation {
        model.foreground()
        await eventually { streams.opened.count == 1 }
        return try XCTUnwrap(streams.opened.first).continuation
    }

    func testABotsMessageRunAndQuestionStayOutOfAlfredsTimeline() async throws {
        let (model, streams, _) = try makeModel()
        let stream = try await start(model, streams)
        stream.yield(.received(try botMessage(1)))
        stream.yield(.received(try botRun(2, status: "running")))
        stream.yield(.received(try botQuestion(3)))
        await eventually { model.chats.lastEventId == 3 }

        XCTAssertEqual(model.timeline.messages, [])
        XCTAssertEqual(model.timeline.runs, [:])
        XCTAssertEqual(model.timeline.questions, [])
        XCTAssertEqual(model.chats.timeline(botId: "helper")?.messages.map(\.id), ["bm1"])
        // A notification for the bot's event has no row in Alfred's chat to scroll to.
        model.openChat(for: NotificationTarget(eventId: 1, runId: nil))
        XCTAssertNil(model.revealRequest)
    }

    func testANewStreamStartsAfterTheLastEventOfAnyChat() async throws {
        let (model, streams, _) = try makeModel()
        let stream = try await start(model, streams)
        stream.yield(.received(try TestData.streamEvent(TestData.messageEvent(3, id: "m3", direction: "out", text: "你好", at: at))))
        stream.yield(.received(try botMessage(7)))
        await eventually { model.chats.lastEventId == 7 }
        XCTAssertEqual(model.timeline.lastEventId, 3)

        model.background()
        model.foreground()

        await eventually { streams.opened.count == 2 }
        XCTAssertEqual(streams.opened.last?.after, 7)
    }

    func testABotsTaskRunReachesTheMergedListAndALaterUpdateReplacesIt() async throws {
        let (model, streams, _) = try makeModel()
        let stream = try await start(model, streams)
        stream.yield(.received(try botRun(1, status: "running")))
        await eventually { model.runs["br1"] != nil }

        XCTAssertEqual(RunPresentation.merged(loaded: [], streamed: model.runs).map(\.status), [.running])

        stream.yield(.received(try botRun(2, status: "done", endedAt: at)))
        await eventually { model.runs["br1"]?.status == .done }

        let merged = RunPresentation.merged(loaded: [], streamed: model.runs)
        XCTAssertEqual(merged.map(\.id), ["br1"])
        XCTAssertEqual(merged.map(\.status), [.done])
        XCTAssertEqual(merged.first?.taskId, "t1")
    }

    func testTheBotListIsLoadedAndAFailedLoadLeavesItAsItWas() async throws {
        let list = botList(botJSON("helper"))
        let (model, _, server) = try makeModel(bots: [list, StubReply(status: 500), StubReply(failure: .notConnectedToInternet)])
        XCTAssertEqual(model.bots, [])

        await model.refreshBots()
        XCTAssertEqual(model.bots.map(\.id), ["helper"])

        await model.refreshBots()
        await model.refreshBots()
        XCTAssertEqual(model.bots.map(\.id), ["helper"])
        XCTAssertEqual(server.requests(to: "/api/bots").count, 3)
    }

    func testTheBotListIsLoadedOnForegroundAndAfterPairing() async throws {
        let (model, _, _) = try makeModel(bots: [botList(botJSON("helper"))])
        model.foreground()
        await eventually { model.bots.map(\.id) == ["helper"] }

        let (fresh, _, server) = try makeModel(bots: [botList(botJSON("helper"))])
        fresh.unpair()
        XCTAssertEqual(fresh.bots, [])
        await fresh.pair(with: server.pairingJSON)
        await eventually { fresh.bots.map(\.id) == ["helper"] }
    }

    func testUnpairingEmptiesTheBotsAndEveryChat() async throws {
        let (model, streams, _) = try makeModel(bots: [botList(botJSON("helper"))])
        let stream = try await start(model, streams)
        stream.yield(.received(try botMessage(1)))
        await eventually { model.chats.timeline(botId: "helper") != nil && !model.bots.isEmpty }

        model.unpair()

        XCTAssertEqual(model.bots, [])
        XCTAssertNil(model.chats.timeline(botId: "helper"))
        XCTAssertEqual(model.runs, [:])
        XCTAssertEqual(model.chats.lastEventId, 0)
        XCTAssertEqual(model.timeline, Timeline())
    }
}
