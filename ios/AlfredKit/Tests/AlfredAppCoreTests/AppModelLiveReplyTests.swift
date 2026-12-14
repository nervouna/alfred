import AlfredKit
import Observation
import Synchronization
import XCTest

@testable import AlfredAppCore

/// What a live event tells the views: a delta that finishes no part changes nothing that a view reads, and a reply that
/// changes tells the readers of its chat's replies alone.
@MainActor
final class AppModelLiveReplyTests: XCTestCase {
    private let at = "2026-12-14T03:00:00.000Z"

    private final class Streams: Sendable {
        private let items = Mutex<[AsyncStream<EventStreamUpdate>.Continuation]>([])
        var last: AsyncStream<EventStreamUpdate>.Continuation? { items.withLock { $0.last } }
        func open(_: AlfredClient, after _: Int64) -> AsyncStream<EventStreamUpdate> {
            AsyncStream { continuation in items.withLock { $0.append(continuation) } }
        }
    }

    private struct Bed {
        let model: AppModel
        let stream: AsyncStream<EventStreamUpdate>.Continuation
    }

    private func makeBed(events: [[String: Any]]) async throws -> Bed {
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/bots": StubReply(chunks: [Data(#"{"bots":[]}"#.utf8)])
            case "/api/ping": StubReply(status: 204)
            default: StubReply(status: 404)
            }
        }
        let streams = Streams()
        let model = AppModel(store: InMemoryCredentialStore(try server.credentials()), session: server.session, openStream: streams.open)
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        model.foreground()
        await eventually { streams.last != nil }
        let stream = try XCTUnwrap(streams.last)
        let frames = try events.map { event in
            StoredFrame(id: Int64(event["id"] as! Int), text: String(decoding: try JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]), as: UTF8.self))
        }
        stream.yield(.backlog(try events.map(TestData.streamEvent), stored: frames, caughtUp: true))
        await eventually { model.timeline.lastEventId == Int64(events.count) }
        return Bed(model: model, stream: stream)
    }

    private var log: [[String: Any]] {
        [
            TestData.messageEvent(1, id: "m1", direction: "in", text: "你好", at: at),
            TestData.runEvent(2, run: TestData.runObject("cccccc", status: "running"), at: at),
        ]
    }

    private func delta(_ text: String, run: String = "cccccc", stream: String = "cccccc.1", bot: String? = nil) throws -> StreamEvent {
        var data: [String: Any] = ["runId": run, "streamId": stream, "text": text]
        data["botId"] = bot
        return try TestData.streamEvent(["at": at, "type": "message.delta", "data": data])
    }

    private func step(_ detail: String, run: String = "cccccc") throws -> StreamEvent {
        try TestData.streamEvent(["at": at, "type": "run.step", "data": ["runId": run, "step": ["tool": "Read", "detail": detail, "at": at]]])
    }

    /// Whether what `read` reads is told of a change while `change` runs. The model is drained first.
    private func isTold(_ read: @escaping @MainActor () -> Void, by change: () async -> Void) async -> Bool {
        let told = Mutex(false)
        withObservationTracking { read() } onChange: { told.withLock { $0 = true } }
        await change()
        try? await Task.sleep(for: .milliseconds(30))
        return told.withLock { $0 }
    }

    private func send(_ bed: Bed, _ event: StreamEvent, until condition: @escaping @MainActor () -> Bool) async {
        bed.stream.yield(.received(event))
        await eventually(condition)
    }

    // MARK: What a delta tells

    func testADeltaThatFinishesNoPartTellsNoView() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        await send(bed, try delta("第一段还在"), until: { model.timeline.drafts["cccccc"] != nil })
        let revision = model.chatsRevision

        let repliesTold = await isTold({ _ = model.liveReplies(botId: nil) }) {
            await send(bed, try! delta("写"), until: { model.timeline.drafts["cccccc"]?.text.hasSuffix("写") == true })
        }
        XCTAssertFalse(repliesTold, "the finished parts and the typing state are as they were")
        let chatsTold = await isTold({ _ = model.timeline.messages.count; _ = model.runs; _ = model.bots }) {
            await send(bed, try! delta("着"), until: { model.timeline.drafts["cccccc"]?.text.hasSuffix("着") == true })
        }
        XCTAssertFalse(chatsTold, "a view that reads the chats and no replies is not told")
        let cataloguesTold = await isTold({
            _ = model.taskCatalog
            _ = model.documentCatalog
            _ = model.ideaCatalog
            _ = model.settingsCatalog
        }) {
            await send(bed, try! delta("了"), until: { model.timeline.drafts["cccccc"]?.text.hasSuffix("了") == true })
        }
        XCTAssertFalse(cataloguesTold, "a delta changes no catalog, and says so to no one")
        XCTAssertEqual(model.chatsRevision, revision)
        XCTAssertEqual(model.liveReplies.map(\.parts), [[]])
    }

    func testADeltaThatFinishesAPartTellsTheRepliesAndNothingElse() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        await send(bed, try delta("第一段"), until: { model.timeline.drafts["cccccc"] != nil })
        let revision = model.chatsRevision

        let repliesTold = await isTold({ _ = model.liveReplies(botId: nil) }) {
            await send(bed, try! delta("。\n<!-- split -->\n第二"), until: { model.timeline.drafts["cccccc"]?.text.hasSuffix("第二") == true })
        }
        XCTAssertTrue(repliesTold)
        XCTAssertEqual(model.liveReplies.map(\.parts), [["第一段。"]])
        XCTAssertEqual(model.chatsRevision, revision)
    }

    func testAStepTellsTheRepliesAndTheBannerOfItsChat() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        await send(bed, try delta("写"), until: { model.timeline.drafts["cccccc"] != nil })
        let told = await isTold({ _ = model.liveReplies(botId: nil) }) {
            await send(bed, try! step("notes.md"), until: { model.timeline.latestStep["cccccc"] != nil })
        }
        XCTAssertTrue(told)
        XCTAssertEqual(model.liveReplies.first?.stepText, "Read：notes.md")
        let again = await isTold({ _ = model.liveReplies(botId: nil) }) {
            await send(bed, try! step("other.md"), until: { model.timeline.latestStep["cccccc"]?.detail == "other.md" })
        }
        XCTAssertTrue(again)
        XCTAssertEqual(model.liveReplies.first?.stepText, "Read：other.md")
    }

    func testTheFirstDeltaOfARunTellsTheReplies() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        XCTAssertEqual(model.liveReplies.map(\.parts), [[]], "the running run shows before it writes")
        let told = await isTold({ _ = model.liveReplies(botId: nil) }) {
            await send(bed, try! delta("写\n<!-- split -->\n"), until: { model.timeline.drafts["cccccc"] != nil })
        }
        XCTAssertTrue(told)
        XCTAssertEqual(model.liveReplies.map(\.parts), [["写"]])
    }

    func testADeltaOfAnotherChatDoesNotTellThisChat() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        // The first delta of a chat creates its timeline, which every reader of the chats is told of.
        await send(bed, try delta("你", run: "bbbbbb", stream: "bbbbbb.1", bot: "helper"), until: { model.timeline(botId: "helper").drafts["bbbbbb"] != nil })
        let told = await isTold({ _ = model.liveReplies(botId: nil); _ = model.timeline.messages.count }) {
            await send(bed, try! delta("好\n<!-- split -->\n", run: "bbbbbb", stream: "bbbbbb.1", bot: "helper"), until: { model.timeline(botId: "helper").drafts["bbbbbb"]?.text.hasSuffix(">\n") == true })
        }
        XCTAssertFalse(told)
        XCTAssertEqual(model.liveReplies(botId: "helper").map(\.runId), ["bbbbbb"])
        XCTAssertEqual(model.liveReplies(botId: "helper").first?.parts, ["你好"])
    }

    func testADeltaOfAScheduledTasksRunTellsNoReplies() async throws {
        var task = TestData.runObject("dddddd", status: "running")
        task["taskId"] = "aaaaaa"
        let bed = try await makeBed(events: log + [TestData.runEvent(3, run: task, at: at)])
        let model = bed.model
        await send(bed, try delta("写", run: "dddddd", stream: "dddddd.1"), until: { model.timeline.drafts["dddddd"] != nil })
        let told = await isTold({ _ = model.liveReplies(botId: nil) }) {
            await send(bed, try! delta("着", run: "dddddd", stream: "dddddd.1"), until: { model.timeline.drafts["dddddd"]?.text == "写着" })
        }
        XCTAssertFalse(told)
        XCTAssertEqual(model.liveReplies.map(\.runId), ["cccccc"])
    }

    // MARK: What the replies are

    func testTheRepliesAreTheOnesTheWholeDraftGivesHoweverItWasCut() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        let text = "一\n<!-- split -->\n二\n```\n<!-- split -->\n```\n三<!-- split -->\n\n<!-- split -->\n四"
        var soFar = ""
        for character in text {
            soFar.append(character)
            let expected = soFar
            await send(bed, try delta(String(character)), until: { model.timeline.drafts["cccccc"]?.text == expected })
            XCTAssertEqual(model.liveReplies.first?.parts, ReplyParts.finished(soFar), soFar.debugDescription)
        }
    }

    func testTheStoredReplyAndTheEndOfTheRunMoveTheRepliesOn() async throws {
        let bed = try await makeBed(events: log)
        let model = bed.model
        await send(bed, try delta("好的\n<!-- split -->\n再说"), until: { model.timeline.drafts["cccccc"] != nil })
        XCTAssertEqual(model.liveReplies.first?.parts, ["好的"])
        var message = TestData.messageEvent(3, id: "m3", direction: "out", text: "好的", at: at)
        var data = message["data"] as? [String: Any] ?? [:]
        data["runId"] = "cccccc"
        message["data"] = data
        let told = await isTold({ _ = model.liveReplies(botId: nil) }) {
            bed.stream.yield(.received(try! TestData.streamEvent(message)))
            await eventually { model.timeline.lastEventId == 3 }
        }
        XCTAssertTrue(told)
        XCTAssertEqual(model.liveReplies.map(\.parts), [[]], "the stored message took the draft")
        XCTAssertEqual(model.liveReplies.map(\.isTyping), [false])
        await send(bed, try delta("下一句", stream: "cccccc.2"), until: { model.timeline.drafts["cccccc"] != nil })
        XCTAssertEqual(model.liveReplies.map(\.isTyping), [true], "writing again is typing")
    }
}
