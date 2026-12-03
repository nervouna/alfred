import AlfredKit
import XCTest

@testable import AlfredAppCore

/// Answering a question from its notification: reading the payload, and what the model sends and says.
@MainActor
final class NotificationAnswerTests: XCTestCase {
    /// The payload of the server's own test for a question of two options.
    private static let two = """
    {"aps":{"alert":{"title":"Alfred","body":"Alfred 想问你：报告用哪种格式？\\n1. PDF\\n2. Markdown"},"sound":"default","thread-id":"chat","category":"question-2"},\
    "eventId":41,"runId":"abcdef","question":{"id":"q-41","text":"报告用哪种格式？","options":["PDF","Markdown"]}}
    """
    private static let bot = """
    {"aps":{"alert":{"title":"助手","body":"助手 想问你：报告用哪种格式？\\n1. PDF\\n2. Markdown"},"sound":"default","thread-id":"chat:helper","category":"question-2"},\
    "eventId":44,"runId":"abcdef","botId":"helper","question":{"id":"q-44","text":"报告用哪种格式？","options":["PDF","Markdown"]}}
    """

    private func userInfo(_ json: String) throws -> [AnyHashable: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [AnyHashable: Any])
    }

    private func twoInfo() -> [AnyHashable: Any] { (try? userInfo(Self.two)) ?? [:] }

    private func question(id: Any = "q-1", text: Any = "红还是蓝？", options: Any = ["红", "蓝"]) -> [AnyHashable: Any] {
        ["question": ["id": id, "text": text, "options": options] as [String: Any]]
    }

    // MARK: The identifiers

    func testTheCategoriesAndActionsAreNamedByTheirCounts() {
        XCTAssertEqual(QuestionNotification.optionCounts, 2...4)
        XCTAssertEqual(QuestionNotification.categoryIdentifier(optionCount: 3), "question-3")
        XCTAssertEqual(QuestionNotification.actionIdentifier(number: 2), "answer-2")
        XCTAssertEqual(QuestionNotification.actionTitle(number: 2), "选 2")
        XCTAssertEqual(QuestionNotification.failureBody("没有网络连接"), "没能回答：没有网络连接")
    }

    // MARK: Reading the payload

    func testTheServersPayloadIsRead() throws {
        let answer = try XCTUnwrap(NotificationAnswer(userInfo: userInfo(Self.two), category: "question-2", action: "answer-2"))
        XCTAssertEqual(answer.questionId, "q-41")
        XCTAssertEqual(answer.key, "报告用哪种格式？")
        XCTAssertEqual(answer.label, "Markdown")
        let first = try XCTUnwrap(NotificationAnswer(userInfo: userInfo(Self.two), category: "question-2", action: "answer-1"))
        XCTAssertEqual(first.label, "PDF")
        let bot = try XCTUnwrap(NotificationAnswer(userInfo: userInfo(Self.bot), category: "question-2", action: "answer-1"))
        XCTAssertEqual(bot.questionId, "q-44")
    }

    func testThreeAndFourOptionsAreRead() {
        let three = NotificationAnswer(userInfo: question(options: ["甲", "乙", "丙"]), category: "question-3", action: "answer-3")
        XCTAssertEqual(three?.label, "丙")
        let four = NotificationAnswer(userInfo: question(options: ["甲", "乙", "丙", "丁"]), category: "question-4", action: "answer-4")
        XCTAssertEqual(four?.label, "丁")
    }

    func testEachWayThePayloadCanBeWrongIsRefused() {
        func read(_ info: [AnyHashable: Any], _ category: String = "question-2", _ action: String = "answer-1") -> NotificationAnswer? {
            NotificationAnswer(userInfo: info, category: category, action: action)
        }
        XCTAssertNotNil(read(question()), "the control")
        XCTAssertNil(read([:]), "no question")
        XCTAssertNil(read(["question": "q"]), "a question that is not an object")
        XCTAssertNil(read(["question": ["text": "红还是蓝？", "options": ["红", "蓝"]] as [String: Any]]), "no id")
        XCTAssertNil(read(["question": ["id": "q-1", "options": ["红", "蓝"]] as [String: Any]]), "no text")
        XCTAssertNil(read(["question": ["id": "q-1", "text": "红还是蓝？"] as [String: Any]]), "no options")
        XCTAssertNil(read(question(id: "")), "an empty id")
        XCTAssertNil(read(question(id: 7)), "a number for an id")
        XCTAssertNil(read(question(text: "")), "an empty text")
        XCTAssertNil(read(question(text: ["红还是蓝？"])), "a list for a text")
        XCTAssertNil(read(question(options: "红")), "options that are not a list")
        XCTAssertNil(read(question(options: ["红", ""])), "an empty label")
        XCTAssertNil(read(question(options: ["红", 3])), "a label that is not a string")
        XCTAssertNil(read(question(options: ["红"]), "question-2"), "one option")
        XCTAssertNil(read(question(options: ["a", "b", "c", "d", "e"]), "question-4"), "five options")
        XCTAssertNil(read(question(options: ["红", "蓝", "绿"]), "question-2"), "more labels than the category says")
        XCTAssertNil(read(question(), "question-3"), "fewer labels than the category says")
        XCTAssertNil(read(question(), "question-5"), "a category beyond four")
        XCTAssertNil(read(question(), "question-1"), "a category below two")
        XCTAssertNil(read(question(), "question-x"), "a category that is not a count")
        XCTAssertNil(read(question(), ""), "no category")
        XCTAssertNil(read(question(), "confirm"), "another category")
        XCTAssertNil(read(question(), "question-2", "answer-3"), "an action with no label")
        XCTAssertNil(read(question(), "question-2", "answer-0"))
        XCTAssertNil(read(question(), "question-2", "answer-x"))
        XCTAssertNil(read(question(), "question-2", "answer-"))
        XCTAssertNil(read(question(), "question-2", "answer-+1"))
        XCTAssertNil(read(question(), "question-2", "answer-01"))
        XCTAssertNil(read(question(), "question-2", "com.apple.UNNotificationDefaultActionIdentifier"))
    }

    func testAnAnswerActionIsTold() {
        XCTAssertTrue(QuestionNotification.isAnswerAction("answer-1"))
        XCTAssertTrue(QuestionNotification.isAnswerAction("answer-9"))
        XCTAssertFalse(QuestionNotification.isAnswerAction("com.apple.UNNotificationDefaultActionIdentifier"))
        XCTAssertFalse(QuestionNotification.isAnswerAction("com.apple.UNNotificationDismissActionIdentifier"))
    }

    func testTheFailureNotificationCarriesTheSameTargetAndNothingToAnswerWith() throws {
        let info = QuestionNotification.failureUserInfo(from: try userInfo(Self.bot))
        XCTAssertEqual(info["eventId"] as? Int, 44)
        XCTAssertEqual(info["runId"] as? String, "abcdef")
        XCTAssertEqual(info["botId"] as? String, "helper")
        XCTAssertNil(info["question"])
        XCTAssertNil(info["aps"])
        XCTAssertEqual(NotificationTarget(userInfo: info), NotificationTarget(userInfo: try userInfo(Self.bot)))
        XCTAssertEqual(QuestionNotification.failureUserInfo(from: try userInfo(Self.two)).count, 2, "Alfred's has no botId")
    }

    // MARK: What the model sends

    /// A paired model that was never in the foreground: no stream, an empty timeline.
    private func bed(commands: [StubReply] = [StubReply(status: 202)]) throws -> ChatTestBed {
        try makeChatTestBed(commands: commands, test: self)
    }

    func testAnActionSendsTheAnswerWithTheTextAsItsKeyForAlfred() async throws {
        let bed = try bed()
        let reason = await bed.model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-2")
        XCTAssertNil(reason)
        XCTAssertEqual(bed.commands.count, 1)
        let command = try XCTUnwrap(bed.commands.first)
        XCTAssertEqual(command["type"] as? String, "question.answer")
        XCTAssertEqual(command["questionId"] as? String, "q-41")
        XCTAssertEqual(command["answers"] as? [String: String], ["报告用哪种格式？": "Markdown"])
        XCTAssertTrue(bed.requests(to: "/api/events").isEmpty, "there is no stream")
        XCTAssertTrue(bed.model.timeline.items.isEmpty, "the timeline is empty")
    }

    func testAnActionsRequestEndsBeforeTheSystemStopsTheApp() async throws {
        let bed = try bed()
        _ = await bed.model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-1")
        let request = try XCTUnwrap(bed.requests(to: "/api/commands").first).request
        XCTAssertEqual(request.timeoutInterval, 10)
    }

    func testAnActionOnABotsQuestionSendsTheSameCommand() async throws {
        let bed = try bed()
        let reason = await bed.model.answerQuestion(fromNotification: try userInfo(Self.bot), category: "question-2", action: "answer-1")
        XCTAssertNil(reason)
        let command = try XCTUnwrap(bed.commands.first)
        XCTAssertEqual(command["questionId"] as? String, "q-44")
        XCTAssertEqual(command["answers"] as? [String: String], ["报告用哪种格式？": "PDF"])
        XCTAssertEqual(Set(command.keys), ["type", "questionId", "answers"])
    }

    func testAnActionThatDoesNotFitSendsNothingAndIsAFailure() async throws {
        let bed = try bed()
        let reason = await bed.model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-3")
        XCTAssertEqual(reason, QuestionNotification.unreadable)
        let none = await bed.model.answerQuestion(fromNotification: [:], category: "question-2", action: "answer-1")
        XCTAssertEqual(none, QuestionNotification.unreadable)
        XCTAssertTrue(bed.commands.isEmpty)
        XCTAssertTrue(bed.model.answeringQuestions.isEmpty)
    }

    // MARK: What the model says

    func testAQuestionThatIsNoLongerWaitingIsAFailureInTheCardsWords() async throws {
        let bed = try bed(commands: [StubReply(status: 404, chunks: [Data(#"{"error":"no such question"}"#.utf8)])])
        let reason = await bed.model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-1")
        XCTAssertEqual(reason, "这个问题已不在等待回答")
        XCTAssertEqual(bed.model.answerFailures["q-41"], reason, "the card says the same")
        XCTAssertFalse(bed.model.answeringQuestions.contains("q-41"))
    }

    func testALostConnectionIsAFailure() async throws {
        for code in [URLError.Code.networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotConnectToHost] {
            let bed = try bed(commands: [StubReply(failure: code)])
            let reason = await bed.model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-1")
            XCTAssertEqual(reason, "没有网络连接", "\(code)")
            XCTAssertNotNil(bed.model.answerFailures["q-41"], "the card shows that it failed")
        }
    }

    func testADeviceThatIsNotPairedIsAFailureAndSendsNothing() async throws {
        let server = StubServer { _ in StubReply(status: 202) }
        let model = AppModel(store: InMemoryCredentialStore(), session: server.session)
        let reason = await model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-1")
        XCTAssertEqual(reason, "这台设备还没有配对")
        XCTAssertTrue(server.log.isEmpty)
    }

    func testAnOtherFailureHasTheCardsGenericWords() async throws {
        let bed = try bed(commands: [StubReply(status: 500)])
        let reason = await bed.model.answerQuestion(fromNotification: try userInfo(Self.two), category: "question-2", action: "answer-1")
        XCTAssertEqual(reason, "回答失败，请重试")
    }

    // MARK: Order and the card

    func testTheSameQuestionAnsweredTwiceSendsTheSecondOnlyAfterTheFirstHasEnded() async throws {
        let bed = try bed(commands: [StubReply(status: 202, delay: 0.4), StubReply(status: 404)])
        let first = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.twoInfo(), category: "question-2", action: "answer-1") }
        await eventually { bed.commands.count == 1 }
        let second = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.twoInfo(), category: "question-2", action: "answer-2") }
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(bed.commands.count, 1, "the second waits for the first")

        let reasons = await (first.value, second.value)
        XCTAssertNil(reasons.0)
        XCTAssertEqual(reasons.1, "这个问题已不在等待回答", "the second was sent, and the question had closed")
        XCTAssertEqual(bed.commands.map { ($0["answers"] as? [String: String])?.values.first }, ["PDF", "Markdown"])
    }

    func testAnActionWaitsForTheSameQuestionAnsweredFromItsCard() async throws {
        let frames = [questionAskedFrame(id: 1, questionId: "q-1", questions: [("红还是蓝？", ["红", "蓝"], false)])]
        let bed = try makeChatTestBed(commands: [StubReply(status: 202, delay: 0.4), StubReply(status: 404)], events: [.stream(frames)], test: self)
        bed.model.foreground()
        await eventually { bed.model.timeline.lastEventId == 1 }
        let asked = try XCTUnwrap(bed.model.timeline.questions.first?.asked)

        let card = Task { @MainActor in await bed.model.answer(asked, choosing: "红") }
        await eventually { bed.commands.count == 1 }
        XCTAssertTrue(bed.model.answeringQuestions.contains("q-1"), "the card is off while it is on its way")
        let action = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.question(), category: "question-2", action: "answer-2") }
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(bed.commands.count, 1, "the action waits")

        await card.value
        let reason = await action.value
        XCTAssertEqual(reason, "这个问题已不在等待回答")
        XCTAssertEqual(bed.commands.count, 2)
    }

    func testAnAnswerThatFollowsAFailedOneIsOnItsWayOnTheCard() async throws {
        let bed = try bed(commands: [StubReply(failure: .networkConnectionLost, delay: 0.3), StubReply(status: 202, delay: 0.6)])
        let first = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.twoInfo(), category: "question-2", action: "answer-1") }
        await eventually { bed.commands.count == 1 }
        let second = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.twoInfo(), category: "question-2", action: "answer-2") }
        let failed = await first.value
        XCTAssertEqual(failed, "没有网络连接")
        await eventually { bed.commands.count == 2 }
        XCTAssertTrue(bed.model.answeringQuestions.contains("q-41"), "the card is off while the second is on its way")
        XCTAssertNil(bed.model.answerFailures["q-41"], "and does not show the first one's failure")
        let sent = await second.value
        XCTAssertNil(sent)
    }

    func testAnAnswerThatWaitedTooLongForTheOneBeforeIsGivenUp() async throws {
        let bed = try makeChatTestBed(commands: [StubReply(status: 404, delay: 0.6)], answerWaitLimit: .milliseconds(100), test: self)
        let first = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.twoInfo(), category: "question-2", action: "answer-1") }
        await eventually { bed.commands.count == 1 }
        let reason = await bed.model.answerQuestion(fromNotification: twoInfo(), category: "question-2", action: "answer-2")
        XCTAssertEqual(reason, "没有网络连接")
        XCTAssertEqual(bed.commands.count, 1, "it was not sent")
        XCTAssertFalse(bed.model.answeringQuestions.contains("q-41"))
        _ = await first.value
    }

    func testAnActionShowsOnTheCardAsOneFromTheCardDoes() async throws {
        let frames = [questionAskedFrame(id: 1, questionId: "q-1", questions: [("红还是蓝？", ["红", "蓝"], false)])]
        let bed = try makeChatTestBed(commands: [StubReply(status: 202, delay: 0.3)], events: [.stream(frames)], test: self)
        bed.model.foreground()
        await eventually { bed.model.timeline.lastEventId == 1 }

        let reason = Task { @MainActor in await bed.model.answerQuestion(fromNotification: self.question(), category: "question-2", action: "answer-1") }
        await eventually { bed.model.answeringQuestions.contains("q-1") }
        XCTAssertNil(bed.model.answerFailures["q-1"])
        let done = await reason.value
        XCTAssertNil(done)
        XCTAssertTrue(bed.model.answeringQuestions.contains("q-1"), "off until the question.answered event")
        XCTAssertEqual(bed.model.timeline.questions.first?.state, .open)
    }
}
