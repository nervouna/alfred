import AlfredKit
import XCTest

@testable import AlfredAppCore

/// What a reply is read as: the bubble's text without addresses or code, cut at 2,000 characters.
final class SpokenTextTests: XCTestCase {
    private func spoken(_ markdown: String) -> String? {
        SpokenText.utterance(markdown: markdown)?.text
    }

    func testPlainTextIsReadAsTheBubbleShowsIt() {
        XCTAssertEqual(spoken("**今天**天气不错。\n\n明天下雨。"), "今天天气不错。\n明天下雨。")
    }

    func testALinkIsReadAsItsText() {
        XCTAssertEqual(spoken("详情见[这篇文章](https://example.com/a)。"), "详情见这篇文章。")
    }

    func testABareURLIsSkipped() {
        XCTAssertEqual(spoken("详情见 https://example.com/a?b=1 这里。"), "详情见  这里。")
        XCTAssertEqual(spoken("详情见 <https://example.com/a> 这里。"), "详情见  这里。")
        XCTAssertEqual(spoken("看 www.example.com 吧"), "看  吧")
    }

    func testACodeBlockIsSaidAsSkippedInTheLanguageOfTheText() {
        XCTAssertEqual(spoken("运行这个命令：\n\n```sh\nls -la\n```\n\n就好了。"), "运行这个命令：\n代码略过\n就好了。")
        let english = SpokenText.utterance(markdown: "Run this command in the terminal to list the files:\n\n```sh\nls -la\n```\n\nThat is all you need.")
        XCTAssertEqual(english?.language, .english)
        XCTAssertEqual(english?.text, "Run this command in the terminal to list the files:\ncode skipped\nThat is all you need.")
    }

    func testAMessageWithOnlyAFileOrAnErrorIsNotRead() throws {
        XCTAssertNil(spoken(""))
        XCTAssertNil(spoken("  \n"))
        let failed = try TestData.streamEvent(TestData.messageEvent(1, id: "m1", direction: "out", text: "出错", at: "2026-12-12T03:00:00.000Z"))
        guard case let .event(stored) = failed, case let .messageCreated(message) = stored.payload else { return XCTFail("not a message") }
        XCTAssertNotNil(SpokenText.utterance(for: message))
        var data = TestData.messageEvent(1, id: "m1", direction: "out", text: "出错", at: "2026-12-12T03:00:00.000Z")
        var payload = data["data"] as? [String: Any] ?? [:]
        payload["error"] = "boom"
        data["data"] = payload
        guard case let .event(withError) = try TestData.streamEvent(data), case let .messageCreated(errored) = withError.payload else { return XCTFail("not a message") }
        XCTAssertNil(SpokenText.utterance(for: errored))
    }

    func testTheTextIsCutAt2000Characters() {
        let long = String(repeating: "长", count: 2500)
        XCTAssertEqual(spoken(long)?.count, 2000)
        XCTAssertEqual(spoken(String(repeating: "短", count: 2000))?.count, 2000)
    }

    func testAnEmojiOnlyReplyIsNotRead() {
        XCTAssertNil(spoken("👌"))
        XCTAssertNil(spoken("👍🏽🎉"))
        XCTAssertNil(spoken("。👌"))
    }

    func testAnEmojiIsLeftOutAndTheSpaceAroundItIsTidied() {
        XCTAssertEqual(spoken("好的👌"), "好的")
        XCTAssertEqual(spoken("Done ✅ thanks"), "Done thanks")
        XCTAssertEqual(spoken("好的 👌，明天见"), "好的，明天见")
    }

    func testAnEmojiSequenceIsLeftOutWhole() throws {
        let family = "我们一家 👨‍👩‍👧 出去玩"
        let flag = "去 🇨🇳 旅行"
        let keycap = "第 1️⃣ 点"
        for markdown in [family, flag, keycap] {
            let result = try XCTUnwrap(spoken(markdown))
            XCTAssertFalse(result.unicodeScalars.contains { $0.properties.isEmoji || $0.properties.isEmojiPresentation })
            XCTAssertFalse(result.unicodeScalars.contains("\u{200D}"))
            XCTAssertFalse(result.unicodeScalars.contains("\u{FE0F}"))
            XCTAssertFalse(result.contains("  "))
        }
        XCTAssertEqual(spoken(family), "我们一家 出去玩")
        XCTAssertEqual(spoken(flag), "去 旅行")
        XCTAssertEqual(spoken(keycap), "第 点")
    }

    func testDigitsAndSymbolsThatAreNotEmojiStay() {
        XCTAssertEqual(spoken("第1步"), "第1步")
        XCTAssertEqual(spoken("C# 和 ©"), "C# 和 ©")
    }

    func testAnEmojiOnlyTableRowAndHeadingVanish() {
        let markdown = "# 👌\n\n正文\n\n| 名称 | 状态 |\n| --- | --- |\n| 甲 | 👌 |\n| 👍 | 🎉 |\n| 乙 | 好 |"
        XCTAssertEqual(spoken(markdown), "正文\n名称，状态\n甲\n乙，好")
    }

    func testTheLanguageIsChineseUnlessTheTextIsEnglish() {
        XCTAssertEqual(SpokenText.language(of: "今天天气很好"), .chinese)
        XCTAssertEqual(SpokenText.language(of: "The weather is nice today."), .english)
        XCTAssertEqual(SpokenText.language(of: "Das Wetter ist heute schön."), .chinese)
    }
}

/// The cases the server's port of the rules (src/speech.ts) is checked against, from fixtures/speech/spoken-text.json.
final class SpokenTextFixtureTests: XCTestCase {
    private struct Case: Decodable {
        let markdown: String
        let text: String?
    }

    func testEveryFixtureCaseIsReadAsTheFixtureSays() throws {
        var url = URL(fileURLWithPath: #filePath)
        // SpokenTextTests.swift -> AlfredAppCoreTests -> Tests -> AlfredKit -> ios -> repository root.
        for _ in 0..<5 { url.deleteLastPathComponent() }
        let data = try Data(contentsOf: url.appending(path: "fixtures/speech/spoken-text.json"))
        let cases = try JSONDecoder().decode([Case].self, from: data)
        XCTAssertGreaterThanOrEqual(cases.count, 12)
        for (index, item) in cases.enumerated() {
            XCTAssertEqual(SpokenText.utterance(markdown: item.markdown)?.text, item.text, "case \(index)")
        }
    }
}
