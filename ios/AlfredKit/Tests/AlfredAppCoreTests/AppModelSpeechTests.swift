import AlfredKit
import Synchronization
import XCTest

@testable import AlfredAppCore

/// Alfred's replies to a dictated message read aloud, through a fake speaker: which replies are read, that only live ones
/// in the chat on screen are, each at most once, never during dictation, and that every stop path stops and forgets.
@MainActor
final class AppModelSpeechTests: XCTestCase {
    private let at = "2026-12-12T03:00:00.000Z"

    private final class Streams: Sendable {
        private let items = Mutex<[AsyncStream<EventStreamUpdate>.Continuation]>([])

        var opened: [AsyncStream<EventStreamUpdate>.Continuation] { items.withLock { $0 } }

        func open(_: AlfredClient, after _: Int64) -> AsyncStream<EventStreamUpdate> {
            AsyncStream { continuation in items.withLock { $0.append(continuation) } }
        }
    }

    private struct Bed {
        let model: AppModel
        let speech: FakeSpeech
        let dictation: FakeDictation
        let streams: Streams
        let server: StubServer

        var stream: AsyncStream<EventStreamUpdate>.Continuation { streams.opened.last! }
    }

    private var directory: URL!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appending(path: "speech-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    /// A paired model in the foreground with Alfred's chat on screen, its stream open.
    private func makeBed(
        speech: FakeSpeech = FakeSpeech(),
        audio: FakeSpeechAudio = FakeSpeechAudio(),
        preferences: SpeechPreferences = SpeechPreferences(),
        eventCache: EventCache? = nil,
        visible: Bool = true
    ) async throws -> Bed {
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/commands": StubReply(status: 202)
            case "/api/bots": StubReply(chunks: [Data(#"{"bots":[]}"#.utf8)])
            case "/api/ping": StubReply(status: 204)
            default: StubReply(status: 404)
            }
        }
        let streams = Streams()
        let dictation = FakeDictation()
        var counter = 0
        let model = AppModel(
            store: InMemoryCredentialStore(try server.credentials()),
            session: server.session,
            dictation: dictation,
            dictationTiming: DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .seconds(60)),
            speech: speech,
            speechPreferences: preferences,
            eventCache: eventCache,
            makeClientId: {
                counter += 1
                return "c-test-\(counter)"
            },
            openStream: streams.open,
            fetchSpeechAudio: audio.fetch
        )
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        await model.refreshDictation()
        model.foreground()
        if visible { model.chatAppeared(nil) }
        await eventually { streams.opened.count == 1 }
        return Bed(model: model, speech: speech, dictation: dictation, streams: streams, server: server)
    }

    // MARK: Events

    private func echo(_ id: Int, clientId: String, runId: String?, input: String? = "voice", bot: String? = nil) -> [String: Any] {
        var data: [String: Any] = [
            "id": "m\(id)", "channel": "app", "direction": "in", "text": "问一下", "files": [Any](), "at": at, "clientId": clientId,
        ]
        data["runId"] = runId
        data["input"] = input
        data["botId"] = bot
        return ["id": id, "at": at, "type": "message.created", "data": data]
    }

    private func reply(_ id: Int, runId: String, text: String, error: String? = nil, files: [String] = [], bot: String? = nil, messageId: String? = nil) -> [String: Any] {
        var data: [String: Any] = [
            "id": messageId ?? "m\(id)", "channel": "app", "direction": "out", "text": text, "at": at, "runId": runId,
            "files": files.map { ["path": $0, "kind": "file"] },
        ]
        data["error"] = error
        data["botId"] = bot
        return ["id": id, "at": at, "type": "message.created", "data": data]
    }

    private func runEnded(_ id: Int, runId: String) -> [String: Any] {
        TestData.runEvent(id, run: TestData.runObject(runId, status: "done", endedAt: at), at: at)
    }

    private func text(_ event: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]), as: UTF8.self)
    }

    private func frame(_ event: [String: Any]) throws -> StoredFrame {
        StoredFrame(id: Int64(try XCTUnwrap(event["id"] as? Int)), text: try text(event))
    }

    /// Delivers events live, one `received` each, and waits until the timeline has taken the last.
    private func deliver(_ events: [[String: Any]], to bed: Bed) async throws {
        for event in events {
            bed.stream.yield(.received(try TestData.streamEvent(event), stored: try frame(event)))
        }
        try await settle(bed, upTo: events)
    }

    /// Delivers events as a connection's backlog.
    private func deliverBacklog(_ events: [[String: Any]], to bed: Bed) async throws {
        bed.stream.yield(.backlog(try events.map(TestData.streamEvent), stored: try events.map(frame)))
        try await settle(bed, upTo: events)
    }

    private func settle(_ bed: Bed, upTo events: [[String: Any]]) async throws {
        let last = Int64(try XCTUnwrap(events.last?["id"] as? Int))
        await eventually { max(bed.model.chats.lastEventId, 0) >= last }
        // Let a read the events started reach the speaker.
        for _ in 0..<5 { await Task.yield() }
    }

    /// Sends a dictated message, as the composer does for a voice draft.
    private func sendVoice(_ bed: Bed) async {
        await bed.model.send("问一下", input: .voice)
    }

    /// A voice message whose run `r1` is spoken, with one reply `第一条` being read and held.
    private func speakingBed() async throws -> Bed {
        let speech = FakeSpeech()
        speech.holds = true
        let bed = try await makeBed(speech: speech)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条"), reply(3, runId: "r1", text: "第二条")], to: bed)
        await eventually { speech.isSaying }
        XCTAssertEqual(speech.texts, ["第一条"])
        XCTAssertTrue(bed.model.isSpeaking)
        return bed
    }

    // MARK: Which replies are read

    func testTheRepliesToAVoiceMessageAreReadInOrderAndTheAudioIsGivenBack() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条"), reply(3, runId: "r1", text: "第二条")], to: bed)
        await eventually { bed.speech.texts == ["第一条", "第二条"] && !bed.model.isSpeaking }
        XCTAssertGreaterThanOrEqual(bed.speech.stops, 1, "the audio is not given back once the queue is empty")
    }

    func testATypedMessagesReplyIsNotRead() async throws {
        let bed = try await makeBed()
        await bed.model.send("问一下")
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1", input: nil), reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
        XCTAssertFalse(bed.model.isSpeaking)
    }

    func testAVoiceMessageFromElsewhereIsNotRead() async throws {
        let bed = try await makeBed()
        try await deliver([echo(1, clientId: "c-other", runId: "r1"), reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [], "a voice message this launch did not send makes no run spoken")
    }

    func testAVoiceMessageWithoutARunIsNotRead() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: nil), reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
    }

    func testAReplyStoredBeforeTheEchoIsNotRead() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        try await deliver([reply(1, runId: "r1", text: "之前"), echo(2, clientId: "c-test-1", runId: "r1"), reply(3, runId: "r1", text: "之后")], to: bed)
        await eventually { bed.speech.texts == ["之后"] }
    }

    func testAReplyAfterTheRunEndedIsNotReadButOneQueuedBeforeIs() async throws {
        let speech = FakeSpeech()
        speech.holds = true
        let bed = try await makeBed(speech: speech)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "一"), reply(3, runId: "r1", text: "二"), runEnded(4, runId: "r1"), reply(5, runId: "r1", text: "三")], to: bed)
        await eventually { speech.isSaying }
        speech.finish()
        await eventually { speech.texts == ["一", "二"] && speech.isSaying }
        speech.finish()
        await eventually { !bed.model.isSpeaking }
        XCTAssertEqual(speech.texts, ["一", "二"])
    }

    func testTheSwitchOffReadsNothing() async throws {
        let preferences = SpeechPreferences()
        preferences.speaksReplies = false
        let bed = try await makeBed(preferences: preferences)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
        XCTAssertFalse(bed.model.isSpeaking)
    }

    func testAReplyWithAnErrorOrOnlyAFileIsNotRead() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        try await deliver([
            echo(1, clientId: "c-test-1", runId: "r1"),
            reply(2, runId: "r1", text: "出错了", error: "boom"),
            reply(3, runId: "r1", text: "", files: ["out/a.pdf"]),
            reply(4, runId: "r1", text: "好了"),
        ], to: bed)
        await eventually { bed.speech.texts == ["好了"] }
    }

    func testChineseIsReadInTheChosenVoiceAndEnglishInTheBestEnglishOne() async throws {
        let speech = FakeSpeech()
        speech.installed = [
            SpeechVoice(id: "zh.default", name: "婷婷", language: "zh-CN", quality: .standard),
            SpeechVoice(id: "zh.premium", name: "语", language: "zh-CN", quality: .premium),
            SpeechVoice(id: "en.default", name: "Fred", language: "en-US", quality: .standard),
            SpeechVoice(id: "en.enhanced", name: "Ava", language: "en-US", quality: .enhanced),
        ]
        let bed = try await makeBed(speech: speech)
        XCTAssertEqual(bed.model.chineseVoices.map(\.id), ["zh.premium", "zh.default"])
        XCTAssertEqual(bed.model.speechVoiceId, "zh.premium", "the default is the best installed Chinese voice")
        bed.model.speechVoiceId = "zh.default"
        await sendVoice(bed)
        try await deliver([
            echo(1, clientId: "c-test-1", runId: "r1"),
            reply(2, runId: "r1", text: "今天北京天气晴朗，最高气温二十度。"),
            reply(3, runId: "r1", text: "The weather in Beijing is sunny today, with a high of twenty degrees."),
        ], to: bed)
        await eventually { speech.said.count == 2 }
        XCTAssertEqual(speech.said.map(\.voiceId), ["zh.default", "en.enhanced"])
        XCTAssertEqual(speech.said.map(\.language), [.chinese, .english])
    }

    func testTheInstalledVoicesAreReadOncePerSettingsVisitNotPerRender() async throws {
        let speech = FakeSpeech()
        speech.installed = [
            SpeechVoice(id: "zh.default", name: "婷婷", language: "zh-CN", quality: .standard),
            SpeechVoice(id: "zh.premium", name: "语", language: "zh-CN", quality: .premium),
        ]
        let bed = try await makeBed(speech: speech)
        for _ in 0..<10 {
            XCTAssertEqual(bed.model.chineseVoices.map(\.id), ["zh.premium", "zh.default"])
            XCTAssertEqual(bed.model.speechVoiceId, "zh.premium")
        }
        XCTAssertEqual(speech.voiceReads, 1)
        // Leaving Settings drops the list: the next visit reads it again, once, and sees a newly installed voice.
        speech.installed.append(SpeechVoice(id: "zh.enhanced", name: "美嘉", language: "zh-CN", quality: .enhanced))
        bed.model.forgetInstalledVoices()
        for _ in 0..<10 { XCTAssertEqual(bed.model.chineseVoices.count, 3) }
        XCTAssertEqual(speech.voiceReads, 2)
    }

    func testAReplySpokenWhileSettingsIsClosedDoesNotKeepTheVoicesForTheNextVisit() async throws {
        let speech = FakeSpeech()
        speech.installed = [SpeechVoice(id: "zh.default", name: "婷婷", language: "zh-CN", quality: .standard)]
        let bed = try await makeBed(speech: speech)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "今天北京天气晴朗，最高气温二十度。")], to: bed)
        await eventually { speech.said.count == 1 }
        // A voice installed after the reply shows on the next visit to Settings.
        speech.installed.append(SpeechVoice(id: "zh.premium", name: "语", language: "zh-CN", quality: .premium))
        XCTAssertEqual(bed.model.chineseVoices.map(\.id), ["zh.premium", "zh.default"])
    }

    func testSpeakingReadsTheVoicesAgainWhenTheCachedListIsEmpty() async throws {
        let speech = FakeSpeech()
        let bed = try await makeBed(speech: speech)
        XCTAssertEqual(bed.model.chineseVoices, [])
        speech.installed = [SpeechVoice(id: "zh.default", name: "婷婷", language: "zh-CN", quality: .standard)]
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "今天北京天气晴朗，最高气温二十度。")], to: bed)
        await eventually { speech.said.count == 1 }
        XCTAssertEqual(speech.said.map(\.voiceId), ["zh.default"])
    }

    // MARK: Invariant 1: live only

    func testAVoiceEchoAndItsReplyFromTheCacheReadNothing() async throws {
        let cacheFile = directory.appending(path: "events.jsonl")
        let cached = [echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "缓存里的")]
        try Data(try cached.map { try text($0) + "\n" }.joined().utf8).write(to: cacheFile)
        let bed = try await makeBed(eventCache: EventCache(file: cacheFile, writer: { $0() }))
        XCTAssertEqual(bed.model.timeline.messages.map(\.text), ["问一下", "缓存里的"])
        // The stream resumes one event early to check the cache, then brings a later reply of the same run.
        try await deliverBacklog([cached[1]], to: bed)
        try await deliver([reply(3, runId: "r1", text: "新的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
        XCTAssertFalse(bed.model.isSpeaking)
    }

    func testAReplyInAChatNotOnScreenIsNotRead() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1")], to: bed)
        // Another chat is on screen now.
        bed.model.chatAppeared("helper")
        try await deliver([reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
    }

    func testAReplyBeforeAnyChatIsOnScreenIsNotRead() async throws {
        let bed = try await makeBed(visible: false)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
    }

    func testAReplyThatArrivesAfterTheAppWasInTheBackgroundIsNotRead() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1")], to: bed)
        bed.model.background()
        bed.model.foreground()
        await eventually { bed.streams.opened.count == 2 }
        try await deliverBacklog([reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
    }

    func testAStopBeforeTheEchoKeepsTheRunSilent() async throws {
        for (path, stop) in [("leaving the chat", { (bed: Bed) in bed.model.chatDisappeared(nil) }), ("the stop control", { (bed: Bed) in bed.model.stopSpeaking() })] {
            let bed = try await makeBed()
            await sendVoice(bed)
            stop(bed)
            bed.model.chatAppeared(nil)
            try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "好的")], to: bed)
            XCTAssertEqual(bed.speech.texts, [], "after \(path), the late echo of a voice message made its run spoken again")
        }
    }

    func testAStopBetweenTwoRepliesSaysNothingMore() async throws {
        let bed = try await speakingBed()
        // The first reply ends, which schedules the second; the chat goes away before that read starts.
        bed.speech.finish()
        await Task.yield()
        bed.model.chatDisappeared(nil)
        for _ in 0..<10 { await Task.yield() }
        XCTAssertEqual(bed.speech.texts, ["第一条"], "a read scheduled before a stop started after it")
        XCTAssertFalse(bed.speech.isSaying)
    }

    // MARK: Invariant 2: once only

    func testAReplyThatArrivesTwiceIsReadOnce() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        let events = [echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "好的")]
        try await deliver(events, to: bed)
        await eventually { bed.speech.texts == ["好的"] }
        // A reconnect replays the backlog, and the same events come again live.
        try await deliverBacklog(events, to: bed)
        try await deliver(events, to: bed)
        // The same message under a later event id.
        try await deliver([reply(3, runId: "r1", text: "好的", messageId: "m2")], to: bed)
        XCTAssertEqual(bed.speech.texts, ["好的"])
    }

    // MARK: Invariant 3: the microphone wins

    func testPressingTheMicrophoneStopsSpeechBeforeDictationStarts() async throws {
        let bed = try await speakingBed()
        var log: [String] = []
        bed.speech.onStop = { log.append("stop") }
        bed.dictation.onStart = { log.append("start") }
        bed.model.pressMicrophone()
        await eventually { bed.dictation.sessions.count == 1 }
        XCTAssertEqual(log.first, "stop")
        XCTAssertEqual(log.firstIndex(of: "start").map { $0 > 0 }, true, "dictation started before speech stopped: \(log)")
        XCTAssertFalse(bed.model.isSpeaking)
        bed.model.releaseMicrophone()
        await eventually { bed.model.dictationState == .idle }
        XCTAssertEqual(bed.speech.texts, ["第一条"], "the reply that waited was read after the dictation")
    }

    /// Every way to start listening stops the reply being read: a finger on the microphone (a tap or a hold), the tap
    /// entry point and a long press of the empty field.
    func testEveryWayToStartListeningStopsSpeech() async throws {
        let starts: [(String, (AppModel) -> Void)] = [
            ("a finger on the microphone", { $0.pressMicrophone() }),
            ("the tap entry point", { $0.tapMicrophone() }),
            ("the field's long press", { $0.pressMicrophone(afterHold: true) }),
        ]
        for (path, start) in starts {
            let bed = try await speakingBed()
            start(bed.model)
            XCTAssertFalse(bed.model.isSpeaking, "\(path) did not stop speech")
            XCTAssertFalse(bed.speech.isSaying, "\(path) left an utterance going")
            await eventually { if case .listening = bed.model.dictationState { true } else { false } }
            bed.model.stopDictation()
            await eventually { bed.model.dictationState == .idle }
        }
    }

    func testAReplyArrivingWhileDictationListensIsNotReadThenOrLater() async throws {
        let bed = try await makeBed()
        await sendVoice(bed)
        // The owner starts the next dictation before the echo of the last one is back.
        bed.model.pressMicrophone()
        await eventually { if case .listening = bed.model.dictationState { true } else { false } }
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "好的")], to: bed)
        XCTAssertEqual(bed.speech.texts, [])
        XCTAssertFalse(bed.model.isSpeaking)
        bed.model.releaseMicrophone()
        await eventually { bed.model.dictationState == .idle }
        try await deliver([reply(3, runId: "r1", text: "然后")], to: bed)
        XCTAssertFalse(bed.speech.texts.contains("好的"), "a reply that arrived during dictation was read later")
    }

    // MARK: Invariant 5: every stop path stops

    /// Runs a stop path on a model reading `第一条` with `第二条` queued, and checks that the speaker was stopped, the queue
    /// dropped, and a later reply of the run is not read.
    private func checkStops(_ path: String, _ stop: (Bed) async -> Void) async throws {
        let bed = try await speakingBed()
        let before = bed.speech.stops
        await stop(bed)
        await eventually { !bed.model.isSpeaking }
        XCTAssertGreaterThan(bed.speech.stops, before, "\(path) did not stop the speaker")
        XCTAssertFalse(bed.speech.isSaying, "\(path) left an utterance going")
        bed.model.selectedTab = .chat
        bed.model.chatAppeared(nil)
        if bed.model.isPaired {
            // A path that dropped the stream (the background) has a new one now.
            let dropped = bed.stream.isTerminated
            bed.model.foreground()
            await eventually { bed.streams.opened.count == (dropped ? 2 : 1) }
        }
        if bed.model.isPaired {
            try await deliver([reply(10, runId: "r1", text: "后来")], to: bed)
        }
        for _ in 0..<5 { await Task.yield() }
        XCTAssertEqual(bed.speech.texts, ["第一条"], "\(path) did not drop the run's queue")
    }

    func testTheStopControlStops() async throws {
        try await checkStops("the stop control") { $0.model.stopSpeaking() }
    }

    func testTheMicrophoneStops() async throws {
        try await checkStops("the microphone") { bed in
            bed.model.pressMicrophone()
            await eventually { if case .listening = bed.model.dictationState { true } else { false } }
            bed.model.releaseMicrophone()
            await eventually { bed.model.dictationState == .idle }
        }
    }

    func testTheSwitchTurnedOffStops() async throws {
        try await checkStops("the switch") { bed in
            bed.model.speaksReplies = false
            XCTAssertFalse(bed.model.speechPreferences.speaksReplies)
            bed.model.speaksReplies = true
        }
    }

    func testLeavingTheChatStops() async throws {
        try await checkStops("leaving the chat") { $0.model.chatDisappeared(nil) }
    }

    func testLeavingTheChatTabStops() async throws {
        try await checkStops("another tab") { $0.model.selectedTab = .tasks }
    }

    func testTheBackgroundStops() async throws {
        try await checkStops("the background") { $0.model.background() }
    }

    func testAnInterruptionStops() async throws {
        try await checkStops("an interruption") { $0.speech.interrupt() }
    }

    func testUnpairingStops() async throws {
        try await checkStops("unpairing") { $0.model.unpair() }
    }

    // MARK: The server's audio

    private let mp3 = Data("ID3 not really an mp3".utf8)

    /// A spoken run whose first reply `第一条` waits on the audio fetch (`audio.holds`), with `第二条` queued behind it.
    private func fetchingBed(_ audio: FakeSpeechAudio, speech: FakeSpeech = FakeSpeech()) async throws -> Bed {
        audio.holds = true
        let bed = try await makeBed(speech: speech, audio: audio)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条"), reply(3, runId: "r1", text: "第二条")], to: bed)
        await eventually { audio.pending == 1 }
        XCTAssertEqual(audio.ids, ["m2"])
        return bed
    }

    func testAReplyIsPlayedFromTheServersAudioAndNotSpokenOnTheDevice() async throws {
        let audio = FakeSpeechAudio()
        audio.answer = .success(mp3)
        let bed = try await makeBed(audio: audio)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条"), reply(3, runId: "r1", text: "第二条")], to: bed)
        await eventually { bed.speech.played.count == 2 && !bed.model.isSpeaking }
        XCTAssertEqual(audio.ids, ["m2", "m3"], "the app asks for each reply by its message id")
        XCTAssertEqual(bed.speech.texts, [], "audio from the server was also read by the device voice")
    }

    /// Invariant 2: whatever the server answers, the reply is read once on the device, and the queue goes on.
    func testEveryFailureOfTheFetchFallsBackToTheDeviceVoiceOnce() async throws {
        let kinds: [SpeechAudioFailure] = [
            .notFound, .unreadable, .unavailable, .refused, .http(status: 500), .timedOut, .network(.notConnectedToInternet), .notAudio,
        ]
        let failures: [any Error] = kinds + [URLError(.cancelled), CancellationError()]
        for failure in failures {
            let audio = FakeSpeechAudio()
            audio.answer = .failure(failure)
            let bed = try await makeBed(audio: audio)
            await sendVoice(bed)
            try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条"), reply(3, runId: "r1", text: "第二条")], to: bed)
            await eventually { bed.speech.texts == ["第一条", "第二条"] && !bed.model.isSpeaking }
            XCTAssertEqual(audio.ids, ["m2", "m3"], "\(failure): each reply is fetched once")
            XCTAssertEqual(bed.speech.played, [], "\(failure)")
            XCTAssertNil(bed.model.actionFailure, "\(failure): the fallback shows nothing")
        }
    }

    func testEmptyOrUnplayableAudioFallsBackOnce() async throws {
        let audio = FakeSpeechAudio()
        audio.answer = .success(Data())
        var bed = try await makeBed(audio: audio)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条")], to: bed)
        await eventually { bed.speech.texts == ["第一条"] && !bed.model.isSpeaking }
        XCTAssertEqual(bed.speech.played, [])

        let other = FakeSpeechAudio()
        other.answer = .success(mp3)
        let speech = FakeSpeech()
        speech.playsNothing = true
        bed = try await makeBed(speech: speech, audio: other)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条")], to: bed)
        await eventually { speech.texts == ["第一条"] && !bed.model.isSpeaking }
        XCTAssertEqual(speech.played, [mp3], "the unplayable audio was tried once")
        XCTAssertEqual(other.ids, ["m2"])
    }

    func testAnInterruptionOfThePlayedAudioStopsWithoutReadingItAgain() async throws {
        let audio = FakeSpeechAudio()
        audio.answer = .success(mp3)
        let speech = FakeSpeech()
        speech.holds = true
        let bed = try await makeBed(speech: speech, audio: audio)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条"), reply(3, runId: "r1", text: "第二条")], to: bed)
        await eventually { speech.isSaying }
        speech.interrupt()
        await eventually { !bed.model.isSpeaking }
        for _ in 0..<5 { await Task.yield() }
        XCTAssertEqual(speech.played, [mp3])
        XCTAssertEqual(speech.texts, [])
        XCTAssertEqual(audio.ids, ["m2"])
    }

    /// Invariant 1: each way of silencing a reply, while its audio is still being fetched, plays nothing when the audio
    /// arrives afterwards, and the reply is not read on the device either.
    func testAudioThatArrivesAfterAStopIsNeverPlayed() async throws {
        let stops: [(String, (Bed) async -> Void)] = [
            ("the stop control", { $0.model.stopSpeaking() }),
            ("the switch", { $0.model.speaksReplies = false }),
            ("the microphone", { bed in
                bed.model.pressMicrophone()
                await eventually { if case .listening = bed.model.dictationState { true } else { false } }
            }),
            ("leaving the chat", { $0.model.chatDisappeared(nil) }),
            ("another tab", { $0.model.selectedTab = .tasks }),
            ("the background", { $0.model.background() }),
            ("unpairing", { $0.model.unpair() }),
        ]
        for (path, stop) in stops {
            let audio = FakeSpeechAudio()
            audio.answer = .success(mp3)
            let bed = try await fetchingBed(audio)
            await stop(bed)
            XCTAssertFalse(bed.model.isSpeaking, path)
            audio.release()
            for _ in 0..<10 { await Task.yield() }
            try? await Task.sleep(for: .milliseconds(20))
            XCTAssertEqual(bed.speech.played, [], "\(path): audio that arrived after the stop was played")
            XCTAssertEqual(bed.speech.texts, [], "\(path): the reply was read after the stop")
            XCTAssertEqual(audio.ids, ["m2"], "\(path): the queued reply was fetched")
        }
    }

    func testAFailureThatArrivesAfterAStopDoesNotFallBackToTheDeviceVoice() async throws {
        let audio = FakeSpeechAudio()
        audio.answer = .failure(SpeechAudioFailure.timedOut)
        let bed = try await fetchingBed(audio)
        bed.model.stopSpeaking()
        audio.release()
        for _ in 0..<10 { await Task.yield() }
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(bed.speech.texts, [])
        XCTAssertEqual(bed.speech.played, [])
    }

    /// A stop, then a new spoken reply whose own fetch is under way: the old fetch's late audio is not played in its
    /// place, only the new one's is.
    func testLateAudioOfAStoppedReplyIsNotPlayedForALaterOne() async throws {
        let audio = FakeSpeechAudio()
        audio.answer = .success(mp3)
        let bed = try await fetchingBed(audio)
        bed.model.stopSpeaking()
        bed.model.selectedTab = .chat
        bed.model.chatAppeared(nil)
        await sendVoice(bed)
        try await deliver([echo(4, clientId: "c-test-2", runId: "r2"), reply(5, runId: "r2", text: "新的")], to: bed)
        await eventually { audio.pending == 2 }
        audio.release()
        await eventually { bed.speech.played.count == 1 && !bed.model.isSpeaking }
        XCTAssertEqual(audio.ids, ["m2", "m5"])
        XCTAssertEqual(bed.speech.texts, [])
    }

    func testTheSwitchTurnedOffStopsAudioBeingPlayed() async throws {
        let audio = FakeSpeechAudio()
        audio.answer = .success(mp3)
        let speech = FakeSpeech()
        speech.holds = true
        let bed = try await makeBed(speech: speech, audio: audio)
        await sendVoice(bed)
        try await deliver([echo(1, clientId: "c-test-1", runId: "r1"), reply(2, runId: "r1", text: "第一条")], to: bed)
        await eventually { speech.isSaying }
        let stops = speech.stops
        bed.model.speaksReplies = false
        XCTAssertGreaterThan(speech.stops, stops)
        XCTAssertFalse(speech.isSaying)
        XCTAssertFalse(bed.model.isSpeaking)
    }
}

private extension AsyncStream<EventStreamUpdate>.Continuation {
    /// Whether the model has let go of the stream. It is asked with a yield, which a stream let go refuses.
    var isTerminated: Bool {
        if case .terminated = yield(.disconnected) { return true }
        return false
    }
}
