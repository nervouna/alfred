import AlfredKit
import XCTest

@testable import AlfredAppCore

final class ChatSearchTests: XCTestCase {
    private func time(_ minute: Int) -> String { String(format: "2026-11-28T03:%02d:00.000Z", minute) }

    private func message(_ n: Int, _ text: String, direction: String = "out", files: [String] = [], bot: String? = nil, at minute: Int? = nil) throws -> StreamEvent {
        var event = TestData.messageEvent(n, id: "m\(n)", direction: direction, text: text, files: files, at: time(minute ?? n))
        var data = event["data"] as? [String: Any] ?? [:]
        data["botId"] = bot
        event["data"] = data
        return try TestData.streamEvent(event)
    }

    private func timeline(_ texts: [String], bot: String? = nil) throws -> Timeline {
        var timeline = Timeline(botId: bot)
        for (index, text) in texts.enumerated() { timeline.apply(try message(index + 1, text, bot: bot)) }
        return timeline
    }

    private func ids(_ text: String, _ query: String) throws -> [String] {
        var search = ChatSearch()
        return search.results(for: query, in: [try timeline([text])]).map(\.itemId)
    }

    func testSeveralWordsInAnyOrder() throws {
        XCTAssertEqual(try ids("the quick brown fox", "fox quick"), ["m-m1"])
        XCTAssertEqual(try ids("the quick brown fox", "quick  \u{3000} dog"), [])
    }

    func testCaseDiacriticsAndWidthDoNotMatter() throws {
        XCTAssertEqual(try ids("Café Ｌatte ＡＢＣ", "CAFE"), ["m-m1"])
        XCTAssertEqual(try ids("Cafe", "café"), ["m-m1"])
        XCTAssertEqual(try ids("abc ＡＢＣ", "ａｂｃ"), ["m-m1"])
        XCTAssertEqual(try ids("カタカナ", "ｶﾀｶﾅ"), ["m-m1"])
        XCTAssertEqual(try ids("Straße", "STRASSE"), ["m-m1"])
    }

    func testChineseMatchesAsASubstring() throws {
        XCTAssertEqual(try ids("今天去上海出差", "海出"), ["m-m1"])
        XCTAssertEqual(try ids("今天去上海出差", "出海"), [])
    }

    func testMarkdownSyntaxDoesNotMatch() throws {
        XCTAssertEqual(try ids("some **bold** text", "**"), [])
        XCTAssertEqual(try ids("some **bold** text", "bold"), ["m-m1"])
        XCTAssertEqual(try ids("see [docs](https://example.com/secret)", "secret"), [])
        XCTAssertEqual(try ids("see [docs](https://example.com/secret)", "docs"), ["m-m1"])
    }

    func testAFilesNameMatches() throws {
        var timeline = Timeline()
        timeline.apply(try message(1, "报告写好了", files: ["out/月度报告.pdf"]))
        var search = ChatSearch()
        XCTAssertEqual(search.results(for: "月度", in: [timeline]).map(\.itemId), ["m-m1"])
        XCTAssertEqual(search.results(for: "out", in: [timeline]), [], "the folder is not the name")
    }

    func testAQuestionsTextAndItsAnswerMatch() throws {
        var timeline = Timeline()
        let asked: [String: Any] = [
            "id": "q1", "runId": "r1",
            "questions": [["question": "红还是蓝？", "header": "问题", "multiSelect": false,
                           "options": [["label": "红", "description": "x"], ["label": "蓝", "description": "y"]]]],
        ]
        timeline.apply(try message(1, "你好"))
        timeline.apply(try TestData.streamEvent(["id": 2, "at": time(2), "type": "question.asked", "data": asked]))
        var search = ChatSearch()
        XCTAssertEqual(search.results(for: "还是", in: [timeline]).map(\.itemId), ["q-q1"])
        XCTAssertEqual(search.results(for: "还是", in: [timeline]).first?.at, search.results(for: "你好", in: [timeline]).first?.at)
        XCTAssertEqual(search.results(for: "紫", in: [timeline]), [])
        let answered: [String: Any] = ["id": "q1", "runId": "r1", "answers": ["红还是蓝？": "紫色"]]
        timeline.apply(try TestData.streamEvent(["id": 3, "at": time(3), "type": "question.answered", "data": answered]))
        XCTAssertEqual(search.results(for: "紫色", in: [timeline]).map(\.itemId), ["q-q1"])
    }

    func testAConfirmationMatchesAsItsCardShowsIt() throws {
        var timeline = Timeline()
        let text = #"创建定时任务「周报」？\n每次运行上限：$1\.00\n简报：看 notes/following\.md"#.replacingOccurrences(of: #"\n"#, with: "\n")
        let asked: [String: Any] = [
            "id": "q1", "runId": "r1",
            "questions": [["question": text, "header": "新任务", "multiSelect": false,
                           "options": [["label": "确认", "description": ""], ["label": "不要", "description": ""]]]],
        ]
        timeline.apply(try TestData.streamEvent(["id": 1, "at": time(1), "type": "question.asked", "data": asked]))
        var search = ChatSearch()
        let result = try XCTUnwrap(search.results(for: "$1.00 following.md", in: [timeline]).first)
        XCTAssertFalse(result.snippet.text.contains("\\"), result.snippet.text)
        let answered: [String: Any] = ["id": "q1", "runId": "r1", "answers": ["其他": "改成周一"]]
        timeline.apply(try TestData.streamEvent(["id": 2, "at": time(2), "type": "question.answered", "data": answered]))
        XCTAssertEqual(search.results(for: "周一", in: [timeline]).map(\.itemId), ["q-q1"])
    }

    func testResultsOfTwoChatsComeNewestFirstWithTheirSender() throws {
        var alfred = Timeline()
        var bot = Timeline(botId: "helper")
        alfred.apply(try message(1, "apple one", at: 10))
        bot.apply(try message(2, "apple two", direction: "in", bot: "helper", at: 20))
        alfred.apply(try message(3, "apple three", at: 30))
        var search = ChatSearch()
        let results = search.results(for: "apple", in: [alfred, bot])
        XCTAssertEqual(results.map(\.itemId), ["m-m3", "m-m2", "m-m1"])
        XCTAssertEqual(results.map(\.chatId), [Bot.alfredId, "helper", Bot.alfredId])
        XCTAssertEqual(results.map(\.sender), [.assistant, .owner, .assistant])
    }

    func testAtMostTwoHundredResultsAndABlankQueryGivesNone() throws {
        var timeline = Timeline()
        for n in 1...250 { timeline.apply(try message(n, "hit \(n)", at: n % 60)) }
        var search = ChatSearch()
        XCTAssertEqual(search.results(for: "hit", in: [timeline]).count, 200)
        XCTAssertEqual(search.results(for: "", in: [timeline]), [])
        XCTAssertEqual(search.results(for: " \n\u{3000}", in: [timeline]), [])
    }

    func testASnippetAtTheStartInTheMiddleAndAtTheEnd() throws {
        let filler = String(repeating: "x", count: 100)
        func snippet(_ text: String, _ query: String) throws -> ChatSearchSnippet {
            var search = ChatSearch()
            return try XCTUnwrap(search.results(for: query, in: [try timeline([text])]).first).snippet
        }
        let start = try snippet("needle " + filler, "needle")
        XCTAssertTrue(start.text.hasPrefix("needle "))
        XCTAssertTrue(start.text.hasSuffix("…"))
        XCTAssertEqual(start.matches, [0..<6])

        let middle = try snippet(filler + " needle " + filler, "needle")
        XCTAssertTrue(middle.text.hasPrefix("…") && middle.text.hasSuffix("…"))
        XCTAssertEqual(String(Array(middle.text)[try XCTUnwrap(middle.matches.first)]), "needle")

        let end = try snippet(filler + " the needle", "needle")
        XCTAssertTrue(end.text.hasPrefix("…"))
        XCTAssertTrue(end.text.hasSuffix("needle"))
        XCTAssertEqual(String(Array(end.text)[try XCTUnwrap(end.matches.first)]), "needle")
    }

    func testASnippetIsOneLineWithAllTheWordsInIt() throws {
        var search = ChatSearch()
        let result = try XCTUnwrap(search.results(for: "beta alpha", in: [try timeline(["first\nalpha\r\nbeta alpha"])]).first)
        XCTAssertEqual(result.snippet.text, "first alpha beta alpha")
        let chars = Array(result.snippet.text)
        XCTAssertEqual(result.snippet.matches.map { String(chars[$0]) }, ["alpha", "beta", "alpha"])
    }

    func testTheCutNeverSplitsAnEmojiOfSeveralScalars() throws {
        let family = "👨‍👩‍👧‍👦"
        let text = String(repeating: family, count: 60) + "needle" + String(repeating: family, count: 60)
        var search = ChatSearch()
        let snippet = try XCTUnwrap(search.results(for: "needle", in: [try timeline([text])]).first).snippet
        let chars = Array(snippet.text)
        XCTAssertEqual(chars.first, "…")
        XCTAssertEqual(chars.last, "…")
        XCTAssertTrue(chars.dropFirst().dropLast().allSatisfy { $0 == Character(family) || "needle".contains($0) })
        XCTAssertEqual(String(chars[try XCTUnwrap(snippet.matches.first)]), "needle")
    }

    func testAMessageThatArrivesAfterTheSearchIsFoundByTheNextOne() throws {
        var timeline = try timeline(["hello"])
        var search = ChatSearch()
        XCTAssertEqual(search.results(for: "later", in: [timeline]), [])
        timeline.apply(try message(2, "found later"))
        XCTAssertEqual(search.results(for: "later", in: [timeline]).map(\.itemId), ["m-m2"])
    }

    func testAPendingMessageIsNotSearched() throws {
        var timeline = Timeline()
        timeline.addPending(clientId: "c1", text: "pending words")
        var search = ChatSearch()
        XCTAssertEqual(search.results(for: "pending", in: [timeline]), [])
    }
}
