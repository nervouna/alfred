import AlfredKit
import Synchronization
import XCTest

@testable import AlfredAppCore

/// The stored events kept on disk: a cold launch over them shows the chats before the stream says anything, the stream
/// resumes after them and checks the server's log against their last line, and a reset or another log removes them.
@MainActor
final class AppModelEventCacheTests: XCTestCase {
    private let at = "2026-12-08T03:00:00.000Z"

    /// Streams the model opens, with the id each was opened after.
    private final class Streams: Sendable {
        struct Opened: Sendable {
            let after: Int64
            let continuation: AsyncStream<EventStreamUpdate>.Continuation

            /// Whether the model has let go of the stream. It is asked with a yield, which a stream let go refuses.
            var isTerminated: Bool {
                if case .terminated = continuation.yield(.disconnected) { return true }
                return false
            }
        }

        private let items = Mutex<[Opened]>([])

        var opened: [Opened] { items.withLock { $0 } }

        func open(_: AlfredClient, after lastEventId: Int64) -> AsyncStream<EventStreamUpdate> {
            AsyncStream { continuation in items.withLock { $0.append(Opened(after: lastEventId, continuation: continuation)) } }
        }
    }

    /// Writes held back until the test lets them run: a write that is on its way.
    private final class HeldWrites: Sendable {
        private let items = Mutex<[@Sendable () -> Void]>([])

        var count: Int { items.withLock { $0.count } }

        func hold(_ write: @escaping @Sendable () -> Void) {
            items.withLock { $0.append(write) }
        }

        /// Runs the first `count` writes held (all by default) and forgets the rest, as a kill does.
        func run(first count: Int? = nil) {
            let writes = items.withLock { held in
                defer { held = [] }
                return held
            }
            for write in writes.prefix(count ?? writes.count) { write() }
        }
    }

    private struct Bed {
        let model: AppModel
        let streams: Streams
        let server: StubServer
    }

    private var directory: URL!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appending(path: "event-cache-\(UUID().uuidString)", directoryHint: .isDirectory)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private var file: URL { directory.appending(path: "events.jsonl") }

    /// A cache over the test's file whose writes land at once.
    private func cache() -> EventCache {
        EventCache(file: file, writer: { $0() })
    }

    private func makeBed(cache: EventCache?, seen: SeenChats = SeenChats(), server: StubServer? = nil) throws -> Bed {
        let streams = Streams()
        let server = server ?? Self.server()
        let model = AppModel(
            store: InMemoryCredentialStore(try server.credentials()),
            session: server.session,
            eventCache: cache,
            seenChats: seen,
            openStream: streams.open
        )
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        return Bed(model: model, streams: streams, server: server)
    }

    private static func server() -> StubServer {
        StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/bots": StubReply(chunks: [Data(#"{"bots":[]}"#.utf8)])
            case "/api/ping": StubReply(status: 204)
            default: StubReply(status: 404)
            }
        }
    }

    private func start(_ bed: Bed, stream number: Int = 1) async throws -> Streams.Opened {
        bed.model.foreground()
        await eventually { bed.streams.opened.count == number }
        return try XCTUnwrap(bed.streams.opened.last)
    }

    // MARK: Events

    private func bot(_ id: Int, _ botId: String) -> [String: Any] {
        let object: [String: Any] = [
            "id": botId, "name": botId, "description": "d", "instructions": "i", "model": "haiku", "runBudgetUsd": 0.5,
            "tools": [Any](), "createdAt": at, "updatedAt": at,
        ]
        return ["id": id, "at": at, "type": "bot.updated", "data": object]
    }

    private func message(_ id: Int, bot: String? = nil, direction: String = "out", text: String? = nil) -> [String: Any] {
        var event = TestData.messageEvent(id, id: "m\(id)", direction: direction, text: text ?? "第\(id)条", at: at)
        if let bot {
            var data = event["data"] as? [String: Any] ?? [:]
            data["botId"] = bot
            event["data"] = data
        }
        return event
    }

    /// The end of an idea generation, which makes a live model read the idea list again.
    private func generationEnded(_ id: Int) -> [String: Any] {
        let run: [String: Any] = [
            "id": "g\(id)", "kind": "ideas", "title": "想法", "status": "done", "startedAt": at, "endedAt": at, "costUsd": 0,
            "files": [Any](),
        ]
        return TestData.runEvent(id, run: run, at: at)
    }

    /// The log the tests start from: a bot, a message in each chat, a running run, a generation's end.
    private var log: [[String: Any]] {
        [
            bot(1, "helper"),
            message(2, text: "你好 Alfred"),
            message(3, bot: "helper", text: "你好助手"),
            TestData.runEvent(4, run: TestData.runObject("r1", status: "running"), at: at),
            generationEnded(5),
            message(6, text: "第六条"),
            message(7, bot: "helper", text: "第七条"),
        ]
    }

    private func text(_ event: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]), as: UTF8.self)
    }

    private func frame(_ event: [String: Any]) throws -> StoredFrame {
        StoredFrame(id: Int64(try XCTUnwrap(event["id"] as? Int)), text: try text(event))
    }

    private func frames(_ events: [[String: Any]]) throws -> [StoredFrame] {
        try events.map(frame)
    }

    private func backlog(_ events: [[String: Any]]) throws -> EventStreamUpdate {
        .backlog(try events.map(TestData.streamEvent), stored: try frames(events))
    }

    /// Writes the cache file as a launch before would have.
    private func writeCache(_ events: [[String: Any]], tail: String = "") throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let lines = try events.map { try text($0) + "\n" }.joined() + tail
        try Data(lines.utf8).write(to: file)
    }

    /// The ids of the lines in the cache file, as a new launch reads them.
    private func cachedIds() -> [Int64] {
        cache().load().map(\.frame.id)
    }

    private func texts(_ model: AppModel, bot: String? = nil) -> [String] {
        model.timeline(botId: bot).messages.map(\.text)
    }

    // MARK: A launch over a cache

    func testAModelOverACacheHasTheBotsAndEveryChatsMessagesBeforeAnyStreamUpdate() throws {
        try writeCache(log)
        let bed = try makeBed(cache: cache())

        XCTAssertEqual(bed.model.bots.map(\.id), ["helper"])
        XCTAssertEqual(texts(bed.model), ["你好 Alfred", "第六条"])
        XCTAssertEqual(texts(bed.model, bot: "helper"), ["你好助手", "第七条"])
        XCTAssertEqual(bed.model.chats.lastEventId, 7)
        XCTAssertEqual(bed.model.runs["r1"]?.status, .running, "a run cached as running is shown running")
        XCTAssertTrue(bed.streams.opened.isEmpty)
        XCTAssertTrue(bed.server.log.isEmpty, "applying the cache asks the server for nothing, not even the ideas")
        XCTAssertNil(bed.model.seenChats.eventId(of: "helper"), "the cache does not count as the stream's backlog")
        XCTAssertNil(bed.model.seenChats.eventId(of: Bot.alfredId))
    }

    func testAModelWithoutACacheOrWithoutAPairingAppliesNothing() throws {
        try writeCache(log)
        XCTAssertEqual(try makeBed(cache: nil).model.chats.lastEventId, 0)

        let server = Self.server()
        let model = AppModel(store: InMemoryCredentialStore(), session: server.session, eventCache: cache())
        XCTAssertEqual(model.chats.lastEventId, 0)
        XCTAssertEqual(cachedIds(), [], "a cache without a pairing belongs to none")
    }

    func testTheStreamResumesBeforeTheCachesLastEventAndThatEventIsNotAppliedTwice() async throws {
        let events = Array(log.prefix(5))
        try writeCache(events)
        let bed = try makeBed(cache: cache())
        let stream = try await start(bed)
        XCTAssertEqual(stream.after, 4)

        // The first event is the cached generation's end: applied again, it would read the idea list.
        stream.continuation.yield(try backlog([log[4], log[5]]))
        await eventually { bed.model.chats.lastEventId == 6 }

        XCTAssertEqual(texts(bed.model), ["你好 Alfred", "第六条"])
        XCTAssertEqual(bed.server.requests(to: "/api/ideas").count, 0, "the cached last event was not applied again")
        XCTAssertEqual(cachedIds(), [1, 2, 3, 4, 5, 6], "and not written again")

        stream.continuation.yield(.received(try TestData.streamEvent(log[6]), stored: try frame(log[6])))
        await eventually { bed.model.chats.lastEventId == 7 }
        XCTAssertEqual(cachedIds(), [1, 2, 3, 4, 5, 6, 7])
    }

    func testTheCheckIsMadeAgainWhenTheStreamDroppedBeforeIt() async throws {
        try writeCache(Array(log.prefix(3)))
        let bed = try makeBed(cache: cache())
        let first = try await start(bed)
        XCTAssertEqual(first.after, 2)

        bed.model.background()
        let second = try await start(bed, stream: 2)
        XCTAssertEqual(second.after, 2, "the cache is not trusted until the server has shown its last event")
    }

    /// A reply of run `r1` in Alfred's chat.
    private func reply(_ id: Int) -> [String: Any] {
        var event = message(id, text: "回复\(id)")
        var data = event["data"] as? [String: Any] ?? [:]
        data["runId"] = "r1"
        event["data"] = data
        return event
    }

    private func typing(_ model: AppModel) -> [AppModel.LiveReply] {
        model.liveReplies(botId: nil).filter(\.isTyping)
    }

    func testARunCachedAsRunningKeepsItsTypingBubbleButIsNotPacedUntilTheBacklogConfirmsIt() async throws {
        // The chat paces only a run it sees typing once confirmed: one cached as running may have ended while the app was
        // closed, and the replies the backlog brings for it are stored already.
        try writeCache(log)
        let bed = try makeBed(cache: cache())
        XCTAssertEqual(typing(bed.model).map(\.runId), ["r1"], "a run cached as running keeps its typing bubble")
        XCTAssertEqual(typing(bed.model).map(\.isConfirmed), [false])

        _ = try await start(bed)
        bed.model.background()
        let stream = try await start(bed, stream: 2)
        XCTAssertEqual(typing(bed.model).map(\.isConfirmed), [false], "a connection that dropped before its backlog confirms nothing")

        // The run answered and ended while the app was closed: its replies show, its typing bubble goes.
        stream.continuation.yield(
            try backlog([log[6], reply(8), reply(9), TestData.runEvent(10, run: TestData.runObject("r1"), at: at)])
        )
        await eventually { bed.model.chats.lastEventId == 10 }
        XCTAssertEqual(texts(bed.model), ["你好 Alfred", "第六条", "回复8", "回复9"])
        XCTAssertEqual(typing(bed.model).map(\.runId), [])
    }

    func testAConnectionThatDroppedPartWayThroughItsBacklogConfirmsNothing() async throws {
        try writeCache(log)
        let bed = try makeBed(cache: cache())
        let stream = try await start(bed)
        let held = [log[6], message(8, bot: "helper")]
        stream.continuation.yield(.backlog(try held.map(TestData.streamEvent), stored: try frames(held), caughtUp: false))
        stream.continuation.yield(.disconnected)
        await eventually { bed.model.chats.lastEventId == 8 }
        XCTAssertEqual(typing(bed.model).map(\.isConfirmed), [false], "what a dropped connection held back is not the whole backlog")

        stream.continuation.yield(.connected)
        stream.continuation.yield(try backlog([reply(9), TestData.runEvent(10, run: TestData.runObject("r1"), at: at)]))
        await eventually { bed.model.chats.lastEventId == 10 }
        XCTAssertEqual(texts(bed.model), ["你好 Alfred", "第六条", "回复9"])
        XCTAssertEqual(typing(bed.model).map(\.runId), [])
    }

    func testARunStillRunningAfterTheBacklogIsConfirmed() async throws {
        try writeCache(log)
        let bed = try makeBed(cache: cache())
        let stream = try await start(bed)
        stream.continuation.yield(try backlog([log[6]]))
        await eventually { self.typing(bed.model).map(\.isConfirmed) == [true] }
    }

    // MARK: Invariant 1

    func testACacheMissingItsLastEventsIsCaughtUpByTheStreamWithNoEventSkippedOrDoubled() async throws {
        // A launch applies the whole log, but only its first write reaches the disk before the app is killed.
        let held = HeldWrites()
        let first = try makeBed(cache: EventCache(file: file, writer: { held.hold($0) }))
        let firstStream = try await start(first)
        firstStream.continuation.yield(try backlog(Array(log.prefix(3))))
        firstStream.continuation.yield(.received(try TestData.streamEvent(log[3]), stored: try frame(log[3])))
        firstStream.continuation.yield(.received(try TestData.streamEvent(log[4]), stored: try frame(log[4])))
        await eventually { first.model.chats.lastEventId == 5 && held.count == 3 }
        first.model.background()
        held.run(first: 1)
        XCTAssertEqual(cachedIds(), [1, 2, 3])

        let relaunch = try makeBed(cache: cache())
        XCTAssertEqual(relaunch.model.chats.lastEventId, 3)
        let stream = try await start(relaunch)
        XCTAssertEqual(stream.after, 2)
        stream.continuation.yield(try backlog(Array(log[2...])))
        await eventually { relaunch.model.chats.lastEventId == 7 }

        XCTAssertEqual(texts(relaunch.model), ["你好 Alfred", "第六条"])
        XCTAssertEqual(texts(relaunch.model, bot: "helper"), ["你好助手", "第七条"])
        XCTAssertEqual(cachedIds(), [1, 2, 3, 4, 5, 6, 7])
    }

    // MARK: Invariant 2

    func testAWriteThatBeganBeforeAnUnpairDoesNotLandAfterIt() async throws {
        let held = HeldWrites()
        let bed = try makeBed(cache: EventCache(file: file, writer: { held.hold($0) }))
        let stream = try await start(bed)
        stream.continuation.yield(try backlog(log))
        await eventually { held.count == 1 }

        bed.model.unpair()
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "the file is gone when the reset returns")
        held.run()

        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertEqual(cachedIds(), [])
    }

    func testAfterAnUnpairAndANewPairingTheCacheIsEmpty() async throws {
        try writeCache(Array(log.prefix(3)))
        let held = HeldWrites()
        let bed = try makeBed(cache: EventCache(file: file, writer: { held.hold($0) }))
        let stream = try await start(bed)
        stream.continuation.yield(try backlog(Array(log[2...4])))
        await eventually { held.count == 1 }

        bed.model.unpair()
        await bed.model.pair(with: bed.server.pairingJSON)
        XCTAssertTrue(bed.model.isPaired)
        held.run()

        XCTAssertEqual(bed.model.chats.lastEventId, 0)
        XCTAssertEqual(cachedIds(), [])
        await eventually { bed.streams.opened.count == 2 }
        let next = try XCTUnwrap(bed.streams.opened.last)
        XCTAssertEqual(next.after, 0)
        next.continuation.yield(try backlog([message(1, text: "新的配对")]))
        await eventually { bed.model.chats.lastEventId == 1 && held.count == 1 }
        held.run()
        XCTAssertEqual(cachedIds(), [1], "the new pairing's cache starts from its own events")
    }

    func testPairingAgainWhilePairedClearsTheCache() async throws {
        try writeCache(log)
        let bed = try makeBed(cache: cache())
        await bed.model.pair(with: bed.server.pairingJSON)
        XCTAssertEqual(bed.model.chats.lastEventId, 0)
        XCTAssertEqual(cachedIds(), [])
    }

    // MARK: Invariant 3

    /// A cache of the log's first three events, and the stream of a launch over it.
    private func launchOverThreeCachedEvents(seen: SeenChats = SeenChats()) async throws -> (Bed, Streams.Opened) {
        try writeCache(Array(log.prefix(3)))
        let bed = try makeBed(cache: cache(), seen: seen)
        bed.model.composerText = "草稿"
        let stream = try await start(bed)
        XCTAssertEqual(stream.after, 2)
        return (bed, stream)
    }

    /// The model discarded the cache and opened a stream from event 0, and builds the chats from the new log.
    private func assertRebuiltFromTheStart(_ bed: Bed, seen: SeenChats, file: StaticString = #filePath, line: UInt = #line) async throws {
        await eventually { bed.streams.opened.count == 2 }
        let restart = try XCTUnwrap(bed.streams.opened.last)
        XCTAssertEqual(restart.after, 0, file: file, line: line)
        XCTAssertEqual(bed.model.chats.lastEventId, 0, file: file, line: line)
        XCTAssertTrue(bed.model.bots.isEmpty, file: file, line: line)
        XCTAssertEqual(cachedIds(), [], file: file, line: line)
        XCTAssertTrue(bed.model.isPaired, "a rebuild does not unpair", file: file, line: line)
        XCTAssertEqual(bed.model.composerText, "草稿", file: file, line: line)
        XCTAssertEqual(seen.eventId(of: Bot.alfredId), 2, "the seen positions stay", file: file, line: line)

        let other = [message(1, text: "另一份日志"), message(2, text: "的第二条")]
        restart.continuation.yield(try backlog(other))
        await eventually { bed.model.chats.lastEventId == 2 }
        XCTAssertEqual(texts(bed.model), ["另一份日志", "的第二条"], file: file, line: line)
        XCTAssertEqual(cachedIds(), [1, 2], file: file, line: line)
        XCTAssertEqual(cache().load().map(\.frame.text), try other.map(text), file: file, line: line)
    }

    private func seenAtTwo() -> SeenChats {
        let seen = SeenChats()
        seen.start(Bot.alfredId, at: 2)
        return seen
    }

    func testAFirstEventThatDiffersFromTheCachedLastLineDiscardsTheCacheAndRebuildsFromEventZero() async throws {
        let seen = seenAtTwo()
        let (bed, stream) = try await launchOverThreeCachedEvents(seen: seen)
        stream.continuation.yield(try backlog([message(3, text: "另一条"), message(4)]))
        try await assertRebuiltFromTheStart(bed, seen: seen)
        XCTAssertTrue(stream.isTerminated, "the stream over the other log is stopped")
    }

    func testAServerWithNoEventAtTheCachedLastIdDiscardsTheCacheAndRebuildsFromEventZero() async throws {
        let seen = seenAtTwo()
        let (bed, stream) = try await launchOverThreeCachedEvents(seen: seen)
        stream.continuation.yield(.backlog([]))
        try await assertRebuiltFromTheStart(bed, seen: seen)
    }

    func testAServerWhoseFirstEventComesAfterTheCachedLastIdDiscardsTheCache() async throws {
        let seen = seenAtTwo()
        let (bed, stream) = try await launchOverThreeCachedEvents(seen: seen)
        stream.continuation.yield(try backlog([message(4), message(5)]))
        try await assertRebuiltFromTheStart(bed, seen: seen)
    }

    // MARK: Invariant 4

    func testATruncatedLastLineIsDroppedAndTheStreamBringsItsEvent() async throws {
        let cut = try String(text(log[2]).prefix(30))
        try writeCache(Array(log.prefix(2)), tail: cut)
        let bed = try makeBed(cache: cache())

        XCTAssertEqual(texts(bed.model), ["你好 Alfred"])
        XCTAssertEqual(bed.model.chats.lastEventId, 2)
        let onDisk = try String(contentsOf: file, encoding: .utf8)
        XCTAssertEqual(onDisk, try text(log[0]) + "\n" + text(log[1]) + "\n", "the cut line is gone, so a later line does not follow it")

        let stream = try await start(bed)
        XCTAssertEqual(stream.after, 1)
        stream.continuation.yield(try backlog(Array(log[1...3])))
        await eventually { bed.model.chats.lastEventId == 4 }
        XCTAssertEqual(texts(bed.model, bot: "helper"), ["你好助手"])
        XCTAssertEqual(cachedIds(), [1, 2, 3, 4])
    }

    func testADamagedLineKeepsTheLinesBeforeIt() throws {
        try writeCache(Array(log.prefix(2)), tail: "not json\n" + (try text(log[2])) + "\n")
        let bed = try makeBed(cache: cache())
        XCTAssertEqual(bed.model.chats.lastEventId, 2)
        XCTAssertEqual(cachedIds(), [1, 2])
    }

    func testAnUnreadableFileIsDiscardedAndTheLaunchStartsFromEventZero() async throws {
        // A folder where the file should be cannot be read as one.
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: true)
        let bed = try makeBed(cache: cache())
        XCTAssertEqual(bed.model.chats.lastEventId, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))

        let stream = try await start(bed)
        XCTAssertEqual(stream.after, 0)
        stream.continuation.yield(try backlog(Array(log.prefix(2))))
        await eventually { bed.model.chats.lastEventId == 2 }
        XCTAssertEqual(cachedIds(), [1, 2])
    }

    func testAFileOfNoWholeLineIsDiscarded() throws {
        try writeCache([], tail: "\u{0}\u{1}garbage")
        let bed = try makeBed(cache: cache())
        XCTAssertEqual(bed.model.chats.lastEventId, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    // MARK: Frames this build cannot decode

    func testACachedFrameThisBuildCannotDecodeIsKeptAndSkippedWhenApplied() async throws {
        let unknown: [String: Any] = ["id": 3, "at": at, "type": "message.created", "data": ["shape": "from a later build"]]
        XCTAssertNil(try? TestData.streamEvent(unknown), "the frame does not decode")
        try writeCache([log[0], log[1], unknown, message(4)])
        let bed = try makeBed(cache: cache())

        XCTAssertEqual(texts(bed.model), ["你好 Alfred", "第4条"])
        XCTAssertEqual(cachedIds(), [1, 2, 3, 4], "the frame stays for a later build")

        let stream = try await start(bed)
        XCTAssertEqual(stream.after, 3)
        let later: [String: Any] = ["id": 6, "at": at, "type": "message.created", "data": ["shape": "later"]]
        stream.continuation.yield(try backlog([message(4), message(5)]))
        stream.continuation.yield(.skipped(try frame(later)))
        await eventually { self.cachedIds() == [1, 2, 3, 4, 5, 6] }
        XCTAssertEqual(texts(bed.model), ["你好 Alfred", "第4条", "第5条"])

        // A frame the stream skipped is still resumed past.
        bed.model.background()
        let next = try await start(bed, stream: 2)
        XCTAssertEqual(next.after, 6)
    }

    func testAMessageWithALineSeparatorThatJSONLeavesRawIsKept() async throws {
        let separated = message(2, text: "前\u{2028}中\u{2029}后")
        let raw = try text(separated)
            .replacingOccurrences(of: "\\u2028", with: "\u{2028}")
            .replacingOccurrences(of: "\\u2029", with: "\u{2029}")
        XCTAssertTrue(raw.unicodeScalars.contains("\u{2028}"), "the frame holds the separator raw, as JSON.stringify writes it")
        let bed = try makeBed(cache: cache())
        let stream = try await start(bed)
        let events = [log[0], separated, message(3)]
        stream.continuation.yield(.backlog(try events.map(TestData.streamEvent), stored: [
            try frame(log[0]), StoredFrame(id: 2, text: raw), try frame(message(3)),
        ]))
        await eventually { bed.model.chats.lastEventId == 3 }

        let relaunch = try makeBed(cache: cache())
        XCTAssertEqual(texts(relaunch.model), ["前\u{2028}中\u{2029}后", "第3条"])
        XCTAssertEqual(cachedIds(), [1, 2, 3])
    }

    func testAFrameThatCannotBeALineStopsTheWritesSoNoLineIsMissingBetweenTwoOthers() async throws {
        let bed = try makeBed(cache: cache())
        let stream = try await start(bed)
        let split = try text(message(2)).replacingOccurrences(of: ",", with: ",\n")
        stream.continuation.yield(.backlog(try [log[0], message(2), message(3)].map(TestData.streamEvent), stored: [
            try frame(log[0]), StoredFrame(id: 2, text: split), try frame(message(3)),
        ]))
        stream.continuation.yield(.received(try TestData.streamEvent(message(4)), stored: try frame(message(4))))
        await eventually { bed.model.chats.lastEventId == 4 }
        XCTAssertEqual(cachedIds(), [1])

        let relaunch = try makeBed(cache: cache())
        let next = try await start(relaunch)
        XCTAssertEqual(next.after, 0, "the stream brings everything after the last whole line")
    }

    // MARK: Unread

    func testUnreadCountsAfterAColdLaunchOverACacheEqualThoseAfterAFullReplay() async throws {
        // scout is first seen in the cached part and has a reply after it, which counts only if the cache started it.
        let events = log + [bot(8, "scout"), message(9, bot: "scout"), message(10, bot: "helper"), message(11), message(12, bot: "scout")]

        func seen() -> SeenChats {
            let seen = SeenChats()
            seen.start(Bot.alfredId, at: 2)
            seen.start("helper", at: 3)
            return seen
        }

        func counts(_ model: AppModel) -> [Int] {
            [model.unreadCount(botId: nil), model.unreadCount(botId: "helper"), model.unreadCount(botId: "scout")]
        }

        let replay = try makeBed(cache: nil, seen: seen())
        let replayStream = try await start(replay)
        replayStream.continuation.yield(try backlog(events))
        await eventually { replay.model.chats.lastEventId == 12 }

        try writeCache(Array(events.prefix(9)))
        let launch = try makeBed(cache: cache(), seen: seen())
        let stream = try await start(launch)
        stream.continuation.yield(try backlog(Array(events[8...])))
        await eventually { launch.model.chats.lastEventId == 12 }

        XCTAssertEqual(counts(launch.model), counts(replay.model))
        XCTAssertEqual(counts(replay.model), [2, 2, 0])
    }
}
