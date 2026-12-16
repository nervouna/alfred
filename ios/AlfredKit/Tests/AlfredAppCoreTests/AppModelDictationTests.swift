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

        XCTAssertEqual(fake.installs, [[Locale(identifier: "zh-CN")]])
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

    // MARK: A start after a recording

    /// A second press right after a commit must not start while the first session is still tearing down.
    func testASecondPressWaitsForTheLastSessionToFinishBeforeStarting() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        fake.holdsFinish = true
        try await dictate(["第一句"], model, fake)
        XCTAssertEqual(model.composerText, "第一句")

        model.pressMicrophone()
        await eventually { fake.sessions.first?.finishedCalls == 1 }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(fake.starts.count, 1, "the second start must wait for the first session's end")
        XCTAssertEqual(model.dictationState, .preparing)

        fake.finishSessions()
        await eventually { fake.sessions.count == 2 && isListening(model) }
        XCTAssertEqual(fake.starts.count, 2)
    }

    /// The press that ends before the old session has finished never records.
    func testAPressReleasedWhileWaitingForTheLastSessionNeverStarts() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        fake.holdsFinish = true
        try await dictate(["第一句"], model, fake)

        model.pressMicrophone()
        await eventually { fake.sessions.first?.finishedCalls == 1 }
        model.releaseMicrophone()
        XCTAssertEqual(model.dictationState, .idle)
        fake.finishSessions()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(fake.starts.count, 1)
        XCTAssertEqual(model.dictationState, .idle)
    }

    /// The commit that the 5 s timer makes, with the transcribers not ended, leads to the same wait.
    func testASecondPressAfterTheFinishingTimerWaitsToo() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(
            fake, timing: DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .milliseconds(50))
        )
        fake.holdsFinish = true
        let first = try await press(model, fake)
        first.endsOnStop = false
        first.say(.finalized("慢"))
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "慢")

        model.pressMicrophone()
        await eventually { first.finishedCalls == 1 }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(fake.starts.count, 1)
        fake.finishSessions()
        await eventually { fake.sessions.count == 2 && isListening(model) }
    }

    func testAFailedStartSaysTheStepAndTheNextPressStillRecords() async throws {
        let fake = FakeDictation()
        fake.startError = DictationStartFailure(step: .tap, domain: "NSOSStatusErrorDomain", code: -10868)
        let (model, _) = try await makeModel(fake)
        model.pressMicrophone()
        await eventually { model.actionFailure != nil }
        XCTAssertEqual(model.actionFailure, "无法开始听写（tap NSOSStatus -10868）")
        XCTAssertEqual(model.dictationState, .idle)

        fake.startError = nil
        _ = try await press(model, fake)
    }

    // MARK: Tap to toggle, hold to talk

    private let tapTiming = DictationTiming(minimumHold: .milliseconds(200), limit: .seconds(60), finishing: .seconds(60))

    /// A touch on the microphone released before the hold: as the view's one gesture reports it.
    private func touch(_ model: AppModel) {
        model.pressMicrophone()
        model.releaseMicrophone()
    }

    func testATapStartsListeningAndASecondTapStopsAndCommits() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: tapTiming)
        touch(model)
        await eventually { fake.sessions.count == 1 && isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(session.isMicrophoneOn, "a tap should leave the microphone on after the finger left")
        session.say(.finalized("点一下说话"))
        await eventually { model.dictationState == .listening(transcript([.finalized("点一下说话")])) }
        touch(model)
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "点一下说话")
        XCTAssertTrue(model.isVoiceDraft)
        XCTAssertEqual(fake.sessions.count, 1)
    }

    func testAHoldEndsOnRelease() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .milliseconds(50), limit: .seconds(60), finishing: .seconds(60)))
        model.pressMicrophone()
        await eventually { fake.sessions.count == 1 && isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        session.say(.finalized("按住说"))
        await eventually { model.dictationState == .listening(transcript([.finalized("按住说")])) }
        model.releaseMicrophone()
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "按住说")
    }

    /// The field's long press has already lasted the hold when it reaches the model: its release ends listening however
    /// soon it follows.
    func testALongPressOfTheFieldEndsOnReleaseHoweverSoon() async throws {
        let fake = FakeDictation()
        fake.holdsStart = true
        let (model, _) = try await makeModel(fake, timing: tapTiming)
        model.pressMicrophone(afterHold: true)
        await eventually { fake.isStarting }
        model.releaseMicrophone()
        XCTAssertEqual(model.dictationState, .idle)
        fake.finishStart()
        await eventually { fake.sessions.first?.isMicrophoneOn == false }
        XCTAssertEqual(model.dictationState, .idle)
    }

    func testALongPressOfTheFieldListensWithoutWaitingForASecondHold() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .seconds(30), limit: .seconds(60), finishing: .seconds(60)))
        model.pressMicrophone(afterHold: true)
        await eventually { isListening(model) }
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
    }

    func testATapWhileFinishingDoesNothing() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: tapTiming)
        touch(model)
        await eventually { isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        session.endsOnStop = false
        session.say(.finalized("一次"))
        touch(model)
        XCTAssertTrue(isFinishing(model))
        touch(model)
        model.tapMicrophone()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(isFinishing(model))
        XCTAssertEqual(fake.sessions.count, 1)
        session.end()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "一次", "one dictation should be appended once")
    }

    /// The tap entry point: starts when idle, stops when listening, and a second tap while a tap's start is still
    /// preparing changes nothing.
    func testTheTapEntryPointTogglesAndIgnoresATapWhilePreparing() async throws {
        let fake = FakeDictation()
        fake.holdsMicrophoneRequest = true
        let (model, _) = try await makeModel(fake, timing: tapTiming)
        model.tapMicrophone()
        await eventually { fake.isAskingForMicrophone }
        XCTAssertEqual(model.dictationState, .preparing)
        model.tapMicrophone()
        touch(model)
        XCTAssertEqual(model.dictationState, .preparing)
        fake.answerMicrophone(true)
        await eventually { isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        model.tapMicrophone()
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
    }

    /// A touch that began as a hold on a tapped session is the next tap: its release stops listening.
    func testAHoldOnATappedSessionStopsItOnRelease() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: tapTiming)
        touch(model)
        await eventually { isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        model.pressMicrophone()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(session.isMicrophoneOn)
        model.releaseMicrophone()
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(fake.sessions.count, 1)
    }

    func testTheLimitStopsATappedSession() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .milliseconds(100), limit: .milliseconds(200), finishing: .seconds(60)))
        touch(model)
        await eventually { isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        session.say(.finalized("说了很久"))
        await eventually { !session.isMicrophoneOn }
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "说了很久")
    }

    func testLeavingTheChatTabStopsATappedSession() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: tapTiming)
        touch(model)
        await eventually { isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        model.selectedTab = .tasks
        XCTAssertFalse(session.isMicrophoneOn)
        await eventually { model.dictationState == .idle }
    }

    // MARK: Invariant 1: the microphone is on only while the owner asked for it and can see it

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

    // MARK: Invariant 4: no result after its session, none twice

    func testALateResultDoesNotChangeTheComposerOrALaterDraft() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .milliseconds(100)))
        let first = try await press(model, fake)
        first.endsOnStop = false
        first.say(.finalized("前半"))
        first.say(.volatile("半句"))
        await eventually { model.dictationState == .listening(transcript([.finalized("前半"), .volatile("半句")])) }
        model.releaseMicrophone()
        // The recogniser never ends its updates: the finishing time runs out and what was finalised is the text, never
        // the guess after it.
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "前半")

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

    // MARK: Invariant 3: voice exactly when the draft holds a dictated part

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
    /// the draft holds a dictated part.
    func testDiscussingWhileDictatingIsVoice() async throws {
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
        XCTAssertFalse(model.composerText.dropFirst(discussed.count).contains("\n"))
        XCTAssertTrue(model.isVoiceDraft)
        await sendComposer(model)
        XCTAssertEqual(try XCTUnwrap(server.requests(to: "/api/commands").first?.command)["input"], "voice")
    }

    func testTypedTextWithADictatedPartGoesAsVoice() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake)
        model.composerText = "打的"
        XCTAssertNil(model.draftInput)
        try await dictate(["说的"], model, fake)
        XCTAssertEqual(model.composerText, "打的说的")
        XCTAssertTrue(model.isVoiceDraft)
        await sendComposer(model)
        XCTAssertEqual(try XCTUnwrap(server.requests(to: "/api/commands").first?.command)["input"], "voice")
    }

    func testDeletingADraftWithADictatedPartMakesItTyped() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake)
        model.composerText = "打的"
        try await dictate(["说的"], model, fake)
        model.composerText = ""
        XCTAssertFalse(model.isVoiceDraft)
        model.composerText = "再打的"
        await sendComposer(model)
        XCTAssertNil(try XCTUnwrap(server.requests(to: "/api/commands").first?.command)["input"])
    }

    // MARK: Appending to a draft

    private func append(_ words: String, to draft: String) async throws -> String {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        model.composerText = draft
        try await dictate([words], model, fake)
        return model.composerText
    }

    func testADictationAfterLatinTextFollowsASpace() async throws {
        let afterLetter = try await append("明天", to: "check the weather")
        XCTAssertEqual(afterLetter, "check the weather 明天")
        let afterDigit = try await append("点", to: "3")
        XCTAssertEqual(afterDigit, "3 点")
        let afterPunctuation = try await append("and more", to: "Hello,")
        XCTAssertEqual(afterPunctuation, "Hello, and more")
        let afterAccent = try await append("ok", to: "café")
        XCTAssertEqual(afterAccent, "café ok")
        // The same letter written as `e` and a combining accent: the grapheme decides, not its last scalar.
        let afterDecomposed = try await append("please", to: "cafe\u{301}")
        XCTAssertEqual(afterDecomposed, "cafe\u{301} please")
    }

    func testADictationAfterChineseTextFollowsDirectly() async throws {
        let afterText = try await append("天气", to: "看看")
        XCTAssertEqual(afterText, "看看天气")
        let afterPunctuation = try await append("明天呢", to: "今天好。")
        XCTAssertEqual(afterPunctuation, "今天好。明天呢")
        let afterQuote = try await append("对", to: "他说「好」")
        XCTAssertEqual(afterQuote, "他说「好」对")
    }

    /// A draft that ends in a space or a line break is already apart from what follows; nothing is added, and a
    /// dictation never starts a line of its own.
    func testADictationAfterWhitespaceFollowsDirectly() async throws {
        let afterSpace = try await append("明天", to: "check ")
        XCTAssertEqual(afterSpace, "check 明天")
        let afterBreak = try await append("明天", to: "第一行\n")
        XCTAssertEqual(afterBreak, "第一行\n明天")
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

    /// The finishing time ran out, the owner sent the draft, then the old session's results come: nothing lands in the
    /// emptied composer and nothing more is sent.
    func testAResultAfterTheDraftWasSentChangesNothing() async throws {
        let fake = FakeDictation()
        let (model, server) = try await makeModel(fake, timing: DictationTiming(minimumHold: .milliseconds(100), limit: .seconds(60), finishing: .milliseconds(50)))
        touch(model)
        await eventually { isListening(model) }
        let session = try XCTUnwrap(fake.sessions.first)
        session.endsOnStop = false
        session.say(.finalized("先说的"))
        await eventually { model.dictationState == .listening(transcript([.finalized("先说的")])) }
        touch(model)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "先说的")
        await sendComposer(model)
        session.say(.finalized("迟到的"))
        session.end()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(model.composerText, "")
        XCTAssertFalse(model.isVoiceDraft)
        XCTAssertEqual(server.requests(to: "/api/commands").map { $0.command?["text"] }, ["先说的"])
    }

    // MARK: Invariant 3: a retried dictation is still voice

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

    // MARK: Two transcribers: Chinese and English on the same audio (#575)

    private let chinese = Locale(identifier: "zh-CN")
    private let english = Locale(identifier: "en-US")
    private let zh = 0
    private let en = 1

    /// A phone that recognises both Chinese and English.
    private func bilingual(englishInstalled: Bool = true) -> FakeDictation {
        let fake = FakeDictation()
        fake.availabilities["en-US"] = .supported(english, installed: englishInstalled)
        return fake
    }

    /// What the field shows while a press is under way.
    private func liveText(_ model: AppModel) -> String? {
        switch model.dictationState {
        case let .listening(heard), let .finishing(heard): heard.text
        case .idle, .preparing, .installing: nil
        }
    }

    func testBothTranscribersStartOnOnePress() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        XCTAssertEqual(model.dictationLocales, [chinese, english])
        XCTAssertEqual(model.dictationLocale, chinese)
        _ = try await press(model, fake)
        XCTAssertEqual(fake.starts, [[chinese, english]])
    }

    func testAPhoneWithOnlyChineseRunsOneTranscriber() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        XCTAssertEqual(model.dictationLocales, [chinese])
        try await dictate(["只有中文"], model, fake)
        XCTAssertEqual(fake.starts, [[chinese]])
        XCTAssertEqual(model.composerText, "只有中文")
    }

    func testAMissingModelOfThePairIsInstalledInOneRequest() async throws {
        let fake = bilingual(englishInstalled: false)
        let (model, _) = try await makeModel(fake)
        XCTAssertFalse(model.dictationInstalled)
        model.pressMicrophone()
        await eventually { model.dictationInstalled && model.dictationState == .idle }
        model.releaseMicrophone()
        XCTAssertEqual(fake.installs, [[chinese, english]])
        XCTAssertTrue(fake.sessions.isEmpty)
        _ = try await press(model, fake)
        XCTAssertEqual(fake.starts, [[chinese, english]])
    }

    func testEnglishSpeechIsCommittedAsEnglish() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("Hellolfrd Can you check the wethern。"), on: zh)
        session.say(.finalized("Hello, Alfred. Can you check the weather?"), on: en)
        await eventually { liveText(model) == "Hello, Alfred. Can you check the weather?" }
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "Hello, Alfred. Can you check the weather?")
        XCTAssertTrue(model.isVoiceDraft)
    }

    /// The live text is English while only English is heard, and switches as soon as the Chinese transcript holds Han.
    func testMandarinIsCommittedAsChinese() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("Jin tian tian qi"), on: en)
        await eventually { liveText(model) == "Jin tian tian qi" }
        session.say(.volatile("今天"), on: zh)
        await eventually { liveText(model) == "今天" }
        session.say(.finalized("今天天气不错。"), on: zh)
        await eventually { liveText(model) == "今天天气不错。" }
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "今天天气不错。")
    }

    /// Invariant 2: the English final and its end come first, the stop lands between the two finals, and the press
    /// waits for the Chinese one.
    func testAnEnglishFinalFirstThenAChineseFinalWithHanCommitsChinese() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.endsOnStop = false
        session.say(.finalized("Jin tian."), on: en)
        await eventually { liveText(model) == "Jin tian." }
        model.releaseMicrophone()
        XCTAssertTrue(isFinishing(model))
        session.end(en)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(isFinishing(model), "the press finished before the Chinese transcriber did")
        XCTAssertEqual(model.composerText, "")
        session.say(.finalized("今天。"), on: zh)
        session.end(zh)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "今天。")
    }

    func testAChineseFinalWithoutHanAndEnglishTextCommitsEnglish() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.endsOnStop = false
        model.releaseMicrophone()
        session.say(.finalized("Hellolfrd。"), on: zh)
        session.end(zh)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(isFinishing(model))
        session.say(.finalized("Hello, Alfred."), on: en)
        session.end(en)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "Hello, Alfred.")
    }

    /// Invariant 1: the live text follows the guesses, the commit only the finals. A Chinese guess with Han shows
    /// Chinese, but the Chinese final holds none, so English is committed, and never the guess.
    func testTheCommitIsChosenOnTheFinalsNotTheGuesses() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("Okay."), on: en)
        session.say(.finalized("OK。"), on: zh)
        await eventually { liveText(model) == "Okay." }
        session.say(.volatile("好"), on: zh)
        await eventually { liveText(model) == "OK。好" }
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "Okay.")
    }

    /// Invariant 3: the Chinese transcriber fails while listening; the microphone stays on and English is the text.
    func testAChineseFailureLeavesTheEnglishText() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("你好"), on: zh)
        await eventually { liveText(model) == "你好" }
        session.fail(zh)
        await eventually { liveText(model) == "" }
        XCTAssertTrue(isListening(model))
        XCTAssertTrue(session.isMicrophoneOn)
        session.say(.finalized("Hello."), on: en)
        await eventually { liveText(model) == "Hello." }
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "Hello.")
    }

    /// Invariant 3: the English transcriber fails while finishing; Chinese is the text even without Han.
    func testAnEnglishFailureWhileFinishingLeavesTheChineseText() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.endsOnStop = false
        session.say(.finalized("OK。"), on: zh)
        session.say(.finalized("Okay."), on: en)
        await eventually { liveText(model) == "Okay." }
        model.releaseMicrophone()
        session.fail(en)
        await eventually { liveText(model) == "OK。" }
        XCTAssertTrue(isFinishing(model))
        session.end(zh)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "OK。")
    }

    /// Invariant 3: both fail while listening; the microphone goes off and the draft is as before the press.
    /// An analyzer error ends every result stream at once (Apple's `SpeechAnalyzer` documentation): what was finalised
    /// before it is kept, chosen by the same rule.
    func testBothFailingKeepsTheFinalisedText() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        model.composerText = "打的"
        let session = try await press(model, fake)
        session.say(.finalized("你好"), on: zh)
        session.say(.finalized("Hello"), on: en)
        session.fail(zh)
        session.fail(en)
        await eventually { model.dictationState == .idle }
        XCTAssertFalse(session.isMicrophoneOn)
        XCTAssertEqual(model.composerText, "打的你好")
        XCTAssertTrue(model.isVoiceDraft)
    }

    func testAFailedSingleTranscriberKeepsTheFinalisedText() async throws {
        let fake = FakeDictation()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.endsOnStop = false
        session.say(.finalized("你好"))
        model.releaseMicrophone()
        session.fail(zh)
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "你好")
        XCTAssertTrue(model.isVoiceDraft)
    }

    /// Invariant 2: the finishing time runs out with the Chinese transcriber still open; its late final, and a late
    /// result of the English one, change nothing.
    func testAFinalOfEitherStreamAfterTheCommitChangesNothing() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake, timing: DictationTiming(minimumHold: .zero, limit: .seconds(60), finishing: .milliseconds(100)))
        let session = try await press(model, fake)
        session.endsOnStop = false
        session.say(.finalized("Hello."), on: en)
        session.end(en)
        model.releaseMicrophone()
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "Hello.")
        session.say(.finalized("你好。"), on: zh)
        session.end(zh)
        session.say(.finalized("Late."), on: en)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(model.composerText, "Hello.")
        XCTAssertEqual(model.dictationState, .idle)
    }

    func testAnInterruptionWithTwoTranscribersCommitsTheChosenText() async throws {
        let fake = bilingual()
        let (model, _) = try await makeModel(fake)
        let session = try await press(model, fake)
        session.say(.finalized("天气。"), on: zh)
        session.say(.finalized("Tian qi."), on: en)
        await eventually { liveText(model) == "天气。" }
        session.say(.interrupted)
        await eventually { !session.isMicrophoneOn }
        await eventually { model.dictationState == .idle }
        XCTAssertEqual(model.composerText, "天气。")
    }

    func testTheChoiceRuleReadsHanInTheChineseTranscript() {
        func heard(_ chinese: String, _ english: String) -> DictationHearing {
            var hearing = DictationHearing(transcribers: 2)
            if !chinese.isEmpty { hearing.apply(.update(.finalized(chinese), transcriber: 0)) }
            if !english.isEmpty { hearing.apply(.update(.finalized(english), transcriber: 1)) }
            return hearing
        }
        // Chinese punctuation is not Han.
        XCTAssertEqual(heard("Hello。", "Hello.").final, "Hello.")
        XCTAssertEqual(heard("3点", "3 o'clock").final, "3点")
        XCTAssertEqual(heard("", "Hi").final, "Hi")
        XCTAssertEqual(heard("", "").final, "")
        // The Chinese transcript has no Han but English heard nothing: the words heard are kept, not dropped.
        XCTAssertEqual(heard("6", "").final, "6")
        // A transcriber that ended changes no more.
        var ended = heard("OK。", "Okay.")
        ended.apply(.ended(transcriber: 0))
        ended.apply(.update(.finalized("好"), transcriber: 0))
        XCTAssertEqual(ended.final, "Okay.")
        XCTAssertFalse(ended.isComplete)
        ended.apply(.ended(transcriber: 1))
        XCTAssertTrue(ended.isComplete)
    }
}
