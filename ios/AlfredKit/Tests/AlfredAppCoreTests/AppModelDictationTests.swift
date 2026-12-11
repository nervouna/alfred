import AlfredKit
import XCTest

@testable import AlfredAppCore

/// Dictation in the composer, driven through a fake recogniser: when the microphone is on, what lands in the composer,
/// and which messages go out as voice.
@MainActor
final class AppModelDictationTests: XCTestCase {
    private let quick = DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .seconds(60))

    private func makeModel(
        _ fake: FakeDictation = FakeDictation(),
        timing: DictationTiming? = nil,
        commands: [StubReply] = []
    ) async throws -> (AppModel, StubServer) {
        let script = ReplyScript(commands)
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/commands": return commands.isEmpty ? StubReply(status: 202) : script.next()
            case "/api/events": return .stream()
            default: return StubReply(status: 204)
            }
        }
        var counter = 0
        let model = AppModel(
            store: InMemoryCredentialStore(try server.credentials()),
            session: server.session,
            dictation: fake,
            dictationTiming: timing ?? quick
        ) {
            counter += 1
            return "c-test-\(counter)"
        }
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        await model.refreshDictation()
        return (model, server)
    }

    private func isListening(_ model: AppModel) -> Bool {
        if case .listening = model.dictationState { true } else { false }
    }

    private func isFinishing(_ model: AppModel) -> Bool {
        if case .finishing = model.dictationState { true } else { false }
    }

    /// Presses the microphone and waits until the new session listens.
    private func press(_ model: AppModel, _ fake: FakeDictation) async throws -> FakeDictationSession {
        let before = fake.sessions.count
        model.pressMicrophone()
        await eventually { fake.sessions.count == before + 1 && isListening(model) }
        return try XCTUnwrap(fake.sessions.last)
    }

    /// Dictates `words` as finalised results and lets go, waiting until the text is in the composer.
    private func dictate(_ words: [String], _ model: AppModel, _ fake: FakeDictation) async throws {
        let session = try await press(model, fake)
        for word in words { session.say(.finalized(word)) }
        await eventually { model.dictationState == .listening(transcript(words.map(DictationUpdate.finalized))) }
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
    }

    private func transcript(_ updates: [DictationUpdate]) -> DictationTranscript {
        var transcript = DictationTranscript()
        for update in updates { transcript.apply(update) }
        return transcript
    }

    /// Sends the composer as the view's send button does: the way it was given is read before the composer is emptied.
    private func sendComposer(_ model: AppModel) async {
        let text = model.composerText
        let input = model.draftInput
        model.composerText = ""
        await model.sendDraft(text, input: input)
    }

    private func idea() throws -> AlfredIdea {
        try TestData.idea("aaaaaa", title: "追踪价格", brief: "每周看一次定价页。")
    }

    // MARK: Availability

    func testAModelWithoutDictationShowsNoMicrophone() async throws {
        let model = AppModel(store: InMemoryCredentialStore(nil))
        await model.refreshDictation()
        XCTAssertNil(model.dictationLocale)
        model.pressMicrophone()
        XCTAssertEqual(model.dictationState, .idle)
    }

    func testChineseIsChosenWhenTheRecogniserSupportsIt() async throws {
        let fake = FakeDictation()
        fake.availabilities["en-US"] = .supported(Locale(identifier: "en-US"), installed: true)
        let (model, _) = try await makeModel(fake)
        XCTAssertEqual(model.dictationLocale, Locale(identifier: "zh-CN"))
    }

    func testAMissingModelIsDownloadedOnTheFirstPressAndNothingIsRecorded() async throws {
        let fake = FakeDictation()
        fake.availabilities["zh-CN"] = .supported(Locale(identifier: "zh-CN"), installed: false)
        let (model, _) = try await makeModel(fake)
        XCTAssertFalse(model.dictationInstalled)

        model.pressMicrophone()
        await eventually { model.dictationInstalled && model.dictationState == .idle }
        model.releaseMicrophone()

        XCTAssertEqual(fake.installs, [Locale(identifier: "zh-CN")])
        XCTAssertEqual(fake.microphoneRequests, 0)
        XCTAssertTrue(fake.sessions.isEmpty)
        // Once it is in, a press records.
        _ = try await press(model, fake)
    }

    // MARK: Permission and short presses

    func testARefusedMicrophoneSaysSoAndRecordsNothing() async throws {
        let fake = FakeDictation()
        fake.microphoneAllowed = false
        let (model, _) = try await makeModel(fake)
        model.pressMicrophone()
        await eventually { model.actionFailure != nil }
        XCTAssertEqual(model.actionFailure, "没有麦克风权限，可以在设置里打开。")
        XCTAssertEqual(model.dictationState, .idle)
        XCTAssertTrue(fake.sessions.isEmpty)
    }

    /// The owner lifts the finger to answer the system's prompt, then refuses: the refusal is still said.
    func testARefusalAfterLettingGoIsStillSaid() async throws {
        let fake = FakeDictation()
        fake.holdsMicrophoneRequest = true
        let (model, _) = try await makeModel(fake)
        model.pressMicrophone()
        await eventually { fake.isAskingForMicrophone }
        model.releaseMicrophone()
        fake.answerMicrophone(false)
        await eventually { model.actionFailure != nil }
        XCTAssertEqual(model.actionFailure, "没有麦克风权限，可以在设置里打开。")
        XCTAssertEqual(model.dictationState, .idle)
        XCTAssertTrue(fake.sessions.isEmpty)
    }

    func testAShortPressRecordsNothingAndLeavesTheComposer() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .milliseconds(200), limit: .seconds(60), finishing: .seconds(60)))
        model.composerText = " "
        model.pressMicrophone()
        model.releaseMicrophone()
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertTrue(fake.sessions.isEmpty)
        XCTAssertEqual(model.dictationState, .idle)
        XCTAssertEqual(model.composerText, " ")
    }

    // MARK: Invariant 1: the microphone is on only while the finger is

    func testLettingGoWhileThePermissionIsAskedRecordsNothing() async throws {
        let fake = FakeDictation()
        fake.holdsMicrophoneRequest = true
        let (model, _) = try await makeModel(fake)
        model.pressMicrophone()
        await eventually { fake.isAskingForMicrophone }
        model.releaseMicrophone()
        XCTAssertEqual(model.dictationState, .idle)
        fake.answerMicrophone(true)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertTrue(fake.sessions.isEmpty, "a session started after the finger left")
        XCTAssertEqual(model.dictationState, .idle)
    }

    /// The finger leaves while the recogniser starts: the session it returns has its microphone turned off at once.
    func testLettingGoWhileTheRecogniserStartsStopsTheSession() async throws {
        let fake = FakeDictation()
        fake.holdsStart = true
        let (model, _) = try await makeModel(fake)
        model.pressMicrophone()
        await eventually { fake.isStarting }
        model.releaseMicrophone()
        XCTAssertEqual(model.dictationState, .idle)
        fake.finishStart()
        await eventually { fake.sessions.count == 1 }
        await eventually { fake.sessions.first?.isMicrophoneOn == false }
        XCTAssertEqual(model.dictationState, .idle)
        XCTAssertEqual(model.composerText, "")
    }

    func testReleasingStopsTheMicrophone() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        XCTAssertTrue(session.isMicrophoneOn)
        model.releaseMicrophone()
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
    }

    func testTheLimitStopsTheMicrophoneAsIfReleased() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .zero, limit: .milliseconds(100), finishing: .seconds(60)))
        let session = try await press(model, fake)
        session.say(.finalized("说了很久"))
        await eventually { !session.isMicrophoneOn }
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "说了很久")
        XCTAssertTrue(model.isVoiceDraft)
    }

    func testAnInterruptionStopsTheMicrophone() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("你好"))
        session.say(.interrupted)
        await eventually { !session.isMicrophoneOn }
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "你好")
    }

    func testASessionThatEndsByItselfTurnsTheMicrophoneOff() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("断了"))
        session.end()
        await eventually { model.dictationState == .idle }
        XCTAssertFalse(session.isMicrophoneOn)
        XCTAssertEqual(model.composerText, "断了")
    }

    func testGoingToTheBackgroundStopsTheMicrophone() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        model.background()
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
    }

    func testLeavingTheChatStopsTheMicrophone() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        model.chatAppeared(nil)
        let session = try await press(model, fake)
        model.chatDisappeared(nil)
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
    }

    func testUnpairingStopsTheMicrophoneAndForgetsTheVoiceDraft() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        try await dictate(["第一句"], model, fake)
        XCTAssertTrue(model.isVoiceDraft)
        let session = try await press(model, fake)
        model.unpair()
        XCTAssertFalse(session.isMicrophoneOn)
        XCTAssertEqual(model.dictationState, .idle)
        XCTAssertEqual(model.composerText, "")
        XCTAssertFalse(model.isVoiceDraft)
    }

    // MARK: The transcript

    func testTheTranscriptKeepsFinalisedResultsInOrderAndTheLatestGuess() {
        var transcript = DictationTranscript()
        transcript.apply(.volatile("今"))
        transcript.apply(.volatile("今天天"))
        XCTAssertEqual(transcript.finalized, "")
        XCTAssertEqual(transcript.volatile, "今天天")
        transcript.apply(.finalized("今天天气"))
        XCTAssertEqual(transcript.text, "今天天气")
        transcript.apply(.volatile("不"))
        transcript.apply(.volatile("不错"))
        XCTAssertEqual(transcript.finalized, "今天天气")
        XCTAssertEqual(transcript.volatile, "不错")
        transcript.apply(.finalized("不错。"))
        transcript.apply(.interrupted)
        XCTAssertEqual(transcript.finalized, "今天天气不错。")
        XCTAssertEqual(transcript.volatile, "")
    }

    func testTheComposerShowsNothingUntilTheWholeTranscriptIsIn() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.volatile("今天"))
        session.say(.finalized("今天天气"))
        session.say(.volatile("不"))
        await eventually { model.dictationState == .listening(transcript([.finalized("今天天气"), .volatile("不")])) }
        XCTAssertEqual(model.composerText, "")
        session.endsOnStop = false
        model.releaseMicrophone()
        XCTAssertTrue(isFinishing(model))
        XCTAssertTrue(model.isDictating, "the send button would show while the session is finishing")
        session.say(.finalized("不错"))
        session.end()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "今天天气不错")
        XCTAssertFalse(model.isDictating)
    }

    // MARK: Invariant 5: no result after its session

    func testALateResultDoesNotChangeTheComposerOrALaterDraft() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .milliseconds(100)))
        let first = try await press(model, fake)
        first.endsOnStop = false
        first.say(.volatile("半句"))
        await eventually { model.dictationState == .listening(transcript([.volatile("半句")])) }
        model.releaseMicrophone()
        // The recogniser never ends its updates: the finishing time runs out and what was heard is the text.
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "半句")

        // A later press while the old session is still open: its results reach neither draft.
        model.composerText = ""
        let second = try await press(model, fake)
        first.say(.finalized("旧的"))
        second.say(.finalized("新的"))
        await eventually { model.dictationState == .listening(transcript([.finalized("新的")])) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(model.dictationState, .listening(transcript([.finalized("新的")])))
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "新的")

        first.say(.finalized("迟到的"))
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(model.composerText, "新的")
    }

    // MARK: Invariant 3: voice exactly when the text began as a dictation

    func testADictationEditedAndSentGoesAsVoice() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake)
        try await dictate(["帮我查", "一下天气"], model, fake)
        XCTAssertEqual(model.composerText, "帮我查一下天气")
        model.composerText += "，明天的"
        await sendComposer(model)

        let command = try XCTUnwrap(server.requests(to: "/api/commands").first?.command)
        XCTAssertEqual(command["text"], "帮我查一下天气，明天的")
        XCTAssertEqual(command["input"], "voice")
        XCTAssertFalse(model.isVoiceDraft)
        XCTAssertEqual(model.timeline.pending.first?.input, .voice)
    }

    func testATypedMessageCarriesNoInput() async throws {
        let (model, server) = try await makeModel()
        model.composerText = "打字的"
        await sendComposer(model)
        let command = try XCTUnwrap(server.requests(to: "/api/commands").first?.command)
        XCTAssertEqual(command, ["type": "message.send", "clientId": "c-test-1", "text": "打字的"])
    }

    func testADictationDeletedThenTypedIsTyped() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake)
        try await dictate(["说的"], model, fake)
        model.composerText = ""
        model.composerText = "打的"
        await sendComposer(model)
        let command = try XCTUnwrap(server.requests(to: "/api/commands").first?.command)
        XCTAssertNil(command["input"])
    }

    func testTheNextMessageAfterASentDictationIsTyped() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake)
        try await dictate(["说的"], model, fake)
        await sendComposer(model)
        model.composerText = "打的"
        await sendComposer(model)
        XCTAssertEqual(server.requests(to: "/api/commands").map { $0.command?["input"] }, ["voice", nil])
    }

    func testDiscussingIntoAnEmptyComposerIsTyped() async throws {
        let (model, server) = try await makeModel()
        model.discuss(try idea())
        XCTAssertNil(model.draftInput)
        await sendComposer(model)
        let command = try XCTUnwrap(server.requests(to: "/api/commands").first?.command)
        XCTAssertNil(command["input"])
    }

    /// 讨论 writes into the composer from another tab while a dictation is under way: the dictation lands after it, and
    /// the draft did not begin as a dictation.
    func testDiscussingWhileDictatingIsTyped() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("我觉得可以"))
        model.discuss(try idea())
        let discussed = model.composerText
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertTrue(model.composerText.hasPrefix(discussed))
        XCTAssertTrue(model.composerText.hasSuffix("我觉得可以"))
        XCTAssertFalse(model.isVoiceDraft)
        await sendComposer(model)
        XCTAssertNil(try XCTUnwrap(server.requests(to: "/api/commands").first?.command)["input"])
    }

    /// A result of the old session arrives after the owner typed a new draft: it changes neither the text nor how it goes.
    func testALateResultDoesNotMakeATypedDraftVoice() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake, timing: DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .milliseconds(50)))
        let session = try await press(model, fake)
        session.endsOnStop = false
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        model.composerText = "打的"
        session.say(.finalized("迟到的"))
        session.end()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(model.composerText, "打的")
        await sendComposer(model)
        XCTAssertNil(try XCTUnwrap(server.requests(to: "/api/commands").first?.command)["input"])
    }

    // MARK: Invariant 4: a retried dictation is still voice

    func testARetriedDictationGoesAsVoiceWithTheSameClientId() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake, commands: [StubReply(failure: .networkConnectionLost), StubReply(status: 202)])
        try await dictate(["重试一下"], model, fake)
        await sendComposer(model)
        let clientId = try XCTUnwrap(model.timeline.pending.first?.clientId)
        XCTAssertEqual(model.failedClientIds, [clientId])

        await model.retry(clientId: clientId)

        let sent = server.requests(to: "/api/commands")
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(sent.map { $0.command?["clientId"] }, [clientId, clientId])
        XCTAssertEqual(sent.map { $0.command?["input"] }, ["voice", "voice"])
        XCTAssertTrue(model.failedClientIds.isEmpty)
    }
}
