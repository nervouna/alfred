import AlfredKit
import XCTest

final class ReplyPartsTests: XCTestCase {
    private let split = ReplyParts.separator

    func testTheSeparatorIsTheDocumentedLine() {
        XCTAssertEqual(ReplyParts.separator, "<!-- split -->")
    }

    func testTextWithoutASeparatorIsOnePart() {
        XCTAssertEqual(ReplyParts.split("第一行\n第二行"), ["第一行\n第二行"])
        XCTAssertEqual(ReplyParts.split("  trimmed \n"), ["trimmed"])
    }

    func testAnEmptyTextHasNoParts() {
        XCTAssertEqual(ReplyParts.split(""), [])
        XCTAssertEqual(ReplyParts.split("  \n\n"), [])
    }

    func testTwoAndThreeParts() {
        XCTAssertEqual(ReplyParts.split("one\n\(split)\ntwo"), ["one", "two"])
        XCTAssertEqual(ReplyParts.split("one\nmore\n\(split)\ntwo\n\n\(split)\n\nthree"), ["one\nmore", "two", "three"])
    }

    func testSurroundingWhitespaceAroundTheSeparatorLine() {
        XCTAssertEqual(ReplyParts.split("one\n  \(split)\t\ntwo"), ["one", "two"])
        XCTAssertEqual(ReplyParts.split("one\r\n\(split)\r\ntwo"), ["one", "two"])
    }

    func testTheSeparatorMustStandAloneOnItsLine() {
        let text = "one \(split) two\n\(split) after\nbefore \(split)"
        XCTAssertEqual(ReplyParts.split(text), [text])
    }

    func testASeparatorInsideAFencedCodeBlockStays() {
        let code = "```\n\(split)\n```"
        XCTAssertEqual(ReplyParts.split("before\n\(code)\nafter"), ["before\n\(code)\nafter"])
        XCTAssertEqual(ReplyParts.split("a\n\(split)\n\(code)\n\(split)\nb"), ["a", code, "b"])
    }

    func testTildeFencesAndLongerFences() {
        let tilde = "~~~swift\n\(split)\n~~~"
        XCTAssertEqual(ReplyParts.split("\(tilde)\n\(split)\nx"), [tilde, "x"])
        // A shorter run does not close a longer fence, and another character does not either.
        let long = "````\n```\n\(split)\n~~~~\n````"
        XCTAssertEqual(ReplyParts.split("\(long)\n\(split)\nx"), [long, "x"])
    }

    func testAnUnfinishedFenceRunsToTheEnd() {
        let text = "a\n\(split)\n```\ncode\n\(split)\nmore"
        XCTAssertEqual(ReplyParts.split(text), ["a", "```\ncode\n\(split)\nmore"])
    }

    func testBackticksOnALineAreInlineCodeNotAFence() {
        XCTAssertEqual(ReplyParts.split("```code``` inline\n\(split)\nx"), ["```code``` inline", "x"])
    }

    func testEmptyPartsAreLeftOut() {
        XCTAssertEqual(ReplyParts.split("\(split)\none\n\(split)\n\(split)\ntwo\n\(split)"), ["one", "two"])
        XCTAssertEqual(ReplyParts.split("\(split)\n\(split)"), [])
    }

    func testAPartIsFinishedOnceASeparatorFollowsIt() {
        XCTAssertEqual(ReplyParts.finished("one"), [])
        XCTAssertEqual(ReplyParts.finished("one\n\(split)\ntw"), ["one"])
        XCTAssertEqual(ReplyParts.finished("one\n\(split)\ntwo\n\(split)"), ["one", "two"])
        XCTAssertEqual(ReplyParts.finished("\(split)\n\(split)\none"), [])
    }

    func testAPartialSeparatorDoesNotFinishAPart() {
        XCTAssertEqual(ReplyParts.finished("one\n<!-- spl"), [])
    }

    func testASeparatorInAnOpenCodeBlockDoesNotFinishAPart() {
        XCTAssertEqual(ReplyParts.finished("a\n```\ncode\n\(split)\nmore"), [])
    }
}

/// The incremental scanner gives what `split` and `finished` give for the whole text, however the text is cut into deltas.
final class ReplyPartsScannerTests: XCTestCase {
    private let split = ReplyParts.separator

    private func scan(_ chunks: [String]) -> ReplyParts.Scanner {
        var scanner = ReplyParts.Scanner()
        for chunk in chunks { scanner.append(chunk) }
        return scanner
    }

    private func assertSame(_ text: String, cuts: [Int], file: StaticString = #filePath, line: UInt = #line) {
        let characters = Array(text)
        var chunks: [String] = []
        var from = 0
        for cut in cuts.sorted() + [characters.count] where cut > from && cut <= characters.count {
            chunks.append(String(characters[from..<cut]))
            from = cut
        }
        var scanner = ReplyParts.Scanner()
        var soFar = ""
        for chunk in chunks {
            scanner.append(chunk)
            soFar += chunk
            XCTAssertEqual(scanner.finished, ReplyParts.finished(soFar), "finished of \(soFar.debugDescription)", file: file, line: line)
            XCTAssertEqual(scanner.split, ReplyParts.split(soFar), "split of \(soFar.debugDescription)", file: file, line: line)
        }
    }

    func testEveryPrefixOfEveryTextAgreesWithTheWholeTextFunctions() {
        let texts = [
            "第一行\n第二行",
            "one\n\(split)\ntwo",
            "one\nmore\n\(split)\ntwo\n\n\(split)\n\nthree",
            "one\r\n\(split)\r\ntwo",
            "one \(split) two\n\(split) after\nbefore \(split)",
            "before\n```\n\(split)\n```\nafter\n\(split)\nlast",
            "a\n\(split)\n```\ncode\n\(split)\nmore",
            "~~~swift\n\(split)\n~~~\n\(split)\nx",
            "````\n```\n\(split)\n~~~~\n````\n\(split)\nx",
            "```code``` inline\n\(split)\nx",
            "\(split)\none\n\(split)\n\(split)\ntwo\n\(split)",
            "  \(split)\t\n\n",
            "",
        ]
        for text in texts {
            let count = text.count
            // One character at a time, as DeepSeek streams, and in a few coarser cuts.
            assertSame(text, cuts: Array(0...count))
            assertSame(text, cuts: [count / 2])
            assertSame(text, cuts: [count / 3, 2 * count / 3])
        }
    }

    func testASeparatorLineThatGrowsIsNoLongerOne() {
        var scanner = scan(["one\n\(split)"])
        XCTAssertEqual(scanner.finished, ["one"], "a separator with no newline yet closes the part before it")
        scanner.append("x")
        XCTAssertEqual(scanner.finished, [], "then it is a line of text")
        XCTAssertEqual(scanner.split, ["one\n\(split)x"])
    }
}
