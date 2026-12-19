import AlfredKit
import SwiftUI
import Synchronization
import UIKit
import XCTest

@testable import Alfred
@testable import AlfredAppCore

/// What a live event costs the chat on screen: the chat is hosted with 500 stored messages, then a reply is streamed
/// into it one character per `message.delta`, as DeepSeek streams. The main thread's CPU time per event (the model
/// taking the event and the list drawing what it changed) is printed, and the model's counters are checked.
@MainActor
final class ChatLiveEventCostTests: XCTestCase {
    private let at = "2026-12-14T03:00:00.000Z"

    private final class Streams: Sendable {
        private let items = Mutex<[AsyncStream<EventStreamUpdate>.Continuation]>([])
        var opened: [AsyncStream<EventStreamUpdate>.Continuation] { items.withLock { $0 } }
        func open(_: AlfredClient, after _: Int64) -> AsyncStream<EventStreamUpdate> {
            AsyncStream { continuation in items.withLock { $0.append(continuation) } }
        }
    }

    private struct Bed {
        let model: AppModel
        let stream: AsyncStream<EventStreamUpdate>.Continuation
        let window: UIWindow
    }

    private func makeBed(messages: Int) async throws -> Bed {
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/bots": StubReply(chunks: [Data(#"{"bots":[]}"#.utf8)])
            case "/api/ping": StubReply(status: 204)
            default: StubReply(status: 404)
            }
        }
        let streams = Streams()
        let model = AppModel(
            store: InMemoryCredentialStore(try server.credentials()),
            session: server.session,
            openStream: streams.open
        )
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        model.foreground()
        await eventually { !streams.opened.isEmpty }
        let stream = try XCTUnwrap(streams.opened.last)

        var events: [[String: Any]] = []
        for number in 1...messages {
            var event = TestData.messageEvent(number, id: "m\(number)", direction: number % 2 == 0 ? "out" : "in", text: "第\(number)条消息，有一点长度，让它占上两行：" + String(repeating: "字", count: number % 40), at: at)
            if number % 2 == 0 {
                var data = event["data"] as? [String: Any] ?? [:]
                data["runId"] = "r\(number / 4)"
                event["data"] = data
            }
            events.append(event)
        }
        events.append(TestData.runEvent(messages + 1, run: TestData.runObject("live", status: "running"), at: at))
        let frames = try events.map { event in
            StoredFrame(id: Int64(event["id"] as! Int), text: String(decoding: try JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]), as: UTF8.self))
        }
        stream.yield(.backlog(try events.map(TestData.streamEvent), stored: frames, caughtUp: true))
        await eventually { model.timeline.lastEventId == Int64(messages + 1) }

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        let host = UIHostingController(rootView: NavigationStack { ChatView(model: model) }.environment(model))
        window.rootViewController = host
        window.makeKeyAndVisible()
        addTeardownBlock { @MainActor in window.isHidden = true }
        settle(window)
        return Bed(model: model, stream: stream, window: window)
    }

    /// Runs the main run loop for a moment so that SwiftUI draws what changed.
    private func settle(_ window: UIWindow, turns: Int = 3) {
        for _ in 0..<turns {
            window.layoutIfNeeded()
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.002))
        }
    }

    private func cpuNanoseconds() -> UInt64 {
        clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
    }

    private func delta(_ text: String) throws -> StreamEvent {
        try TestData.streamEvent([
            "at": at, "type": "message.delta", "data": ["runId": "live", "streamId": "live.1", "text": text],
        ])
    }

    /// Streams `count` one-character deltas and returns the main thread's CPU time for each, in milliseconds.
    private func stream(_ bed: Bed, count: Int, finishing: Set<Int> = []) async throws -> [Double] {
        var costs: [Double] = []
        var length = bed.model.timeline.drafts["live"]?.text.count ?? 0
        for index in 0..<count {
            let text = finishing.contains(index) ? "\n<!-- split -->\n" : "字"
            length += text.count
            let event = try delta(text)
            let start = cpuNanoseconds()
            bed.stream.yield(.received(event))
            var spins = 0
            while (bed.model.timeline.drafts["live"]?.text.count ?? 0) < length, spins < 1000 {
                await Task.yield()
                spins += 1
            }
            settle(bed.window)
            costs.append(Double(cpuNanoseconds() - start) / 1_000_000)
        }
        return costs
    }

    private func report(_ label: String, _ costs: [Double]) {
        let sorted = costs.sorted()
        let mean = costs.reduce(0, +) / Double(costs.count)
        let p95 = sorted[Int(Double(sorted.count - 1) * 0.95)]
        print(String(format: "COST %@: events=%d mean=%.3f ms median=%.3f ms p95=%.3f ms max=%.3f ms total=%.1f ms",
                     label, costs.count, mean, sorted[sorted.count / 2], p95, sorted.last ?? 0, costs.reduce(0, +)))
    }

    func testMeasureTheCostOfADeltaInA500MessageChat() async throws {
        let bed = try await makeBed(messages: 500)
        // The empty pass, for the floor: the same pumping with no event.
        var floor: [Double] = []
        for _ in 0..<50 {
            let start = cpuNanoseconds()
            await Task.yield()
            settle(bed.window)
            floor.append(Double(cpuNanoseconds() - start) / 1_000_000)
        }
        report("floor (no event)", floor)
        // Warm up, then 170 deltas that finish no part.
        _ = try await stream(bed, count: 10)
        report("170 deltas, no part finishes", try await stream(bed, count: 170))
        report("170 deltas, a part finishes every 40th", try await stream(bed, count: 170, finishing: Set(stride(from: 0, to: 170, by: 40))))
        XCTAssertEqual(bed.model.timeline.messages.count, 500)
    }

    /// The storage of a content's rows: the same while the cache hands out the content it kept, new when it builds again.
    private func storage(_ content: ListContent) -> UnsafeRawPointer? {
        content.rows.withUnsafeBytes { $0.baseAddress }
    }

    /// What the list derives from the chats is built again for a change of the chats or of a reply, and for a delta that
    /// changes neither it is not: the history is not walked for it.
    func testADeltaThatChangesNoReplyBuildsNothingAndAFinishedPartBuildsTheRowsOnce() async throws {
        let bed = try await makeBed(messages: 500)
        let cache = ChatContentCache()
        let pacing = ReplyPacing()
        let time = Date(timeIntervalSince1970: 1_800_000_000)
        func content() -> ListContent {
            cache.content(model: bed.model, botId: nil, live: bed.model.liveReplies(botId: nil), pacing: pacing, heldSteps: [], at: time)
        }

        let first = content()
        XCTAssertEqual(first.rows.count, 500)
        XCTAssertEqual(first.senders.count, 500)
        XCTAssertEqual(storage(content()), storage(first), "nothing changed")

        // The first delta of the run, and then 170 that finish no part.
        _ = try await stream(bed, count: 1)
        let started = content()
        _ = try await stream(bed, count: 170)
        XCTAssertEqual(storage(content()), storage(started), "170 deltas that finish no part build no rows")

        // A part finishes: the rows are built once.
        _ = try await stream(bed, count: 1, finishing: [0])
        let finished = content()
        XCTAssertNotEqual(storage(finished), storage(started))
        XCTAssertEqual(storage(content()), storage(finished))
        XCTAssertEqual(finished.rows.count, 501, "the finished part is a row after the 500 messages")
        XCTAssertEqual(finished.senders.count, 501)
    }

    /// The time changes the rows only when a bubble comes due: a later time before that is the same content.
    func testTheRowsHoldUntilTheNextBubbleIsDue() async throws {
        let bed = try await makeBed(messages: 20)
        let cache = ChatContentCache()
        var pacing = ReplyPacing()
        let time = Date(timeIntervalSince1970: 1_800_000_000)
        pacing.follow("x", existing: 0)
        pacing.see(ReplyPacing.Key(runId: "x", index: 0), length: 10, now: time)
        pacing.see(ReplyPacing.Key(runId: "x", index: 1), length: 10, now: time)
        let due = try XCTUnwrap(pacing.nextShow(after: time))
        func content(at when: Date) -> ListContent {
            cache.content(model: bed.model, botId: nil, live: bed.model.liveReplies(botId: nil), pacing: pacing, heldSteps: [], at: when)
        }

        let first = content(at: time)
        XCTAssertEqual(storage(content(at: time.addingTimeInterval(0.1))), storage(first), "nothing came due in between")
        XCTAssertEqual(storage(content(at: due.addingTimeInterval(-0.001))), storage(first))
        XCTAssertNotEqual(storage(content(at: due)), storage(first), "the bubble is due")
    }
}
