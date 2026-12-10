import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-long-message` and looks at the long messages of Alfred's: the chat
/// shows each whole, with no cut, no fade and no Button in place of its text, and scrolling reaches the end of it, and a chat
/// opened from the list on these loaded messages shows them at once. It runs no
/// model. The pairing comes from the environment variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to xcodebuild);
/// without it the test skips itself.
///
/// The long message is 24 paragraphs `第 n 段` and a last one, `最后一行`. After it the seed has a reply of three parts of one
/// run (the first 12 to 14 lines, ending in `第一条的末行`) and an answer with no run of 11 to 13 lines (ending in
/// `没有运行的末行`).
final class WholeMessageUITests: XCTestCase {
    private let patience: TimeInterval = 30
    private let lastLine = "最后一行"

    @MainActor
    func testALongMessageIsShownInFullAndScrollsToItsEnd() throws {
        let app = try launchPaired()
        let composer = element("composer", in: app)
        let long = element("message.out.seed-long-3", in: app)
        let list = app.scrollViews.firstMatch
        XCTAssertTrue(list.waitForExistence(timeout: patience), "no list\n\(app.debugDescription)")

        // The chat opens on the newest message: scroll up to the end of the long one. The part of the list between the
        // header's avatar (above 270 pt) and the composer is where text can be read.
        var swipes = 0
        while !(long.exists && long.frame.maxY > 270 && long.frame.maxY <= composer.frame.minY), swipes < 10 {
            list.swipeDown()
            swipes += 1
        }
        XCTAssertTrue(long.exists, "the long message is not in the chat\n\(app.debugDescription)")
        XCTAssertTrue(
            long.frame.maxY > 270 && long.frame.maxY <= composer.frame.minY,
            "the end of the long message did not come on screen: \(long.frame), composer \(composer.frame)\n\(app.debugDescription)"
        )

        // Whole: far taller than the old cut of ten lines, not a Button standing for the text, and its last line is in it.
        XCTAssertGreaterThan(long.frame.height, 400, "the long message is cut: \(long.frame)")
        XCTAssertNotEqual(long.elementType, .button, "the long message is a button: \(long.frame)\n\(app.debugDescription)")
        XCTAssertTrue(long.label.contains(lastLine), "the long message lost its last line: \(long.label)")
        XCTAssertTrue(long.label.contains("第 24 段"), "the long message lost its text: \(long.label)")

        // A tap on it opens nothing.
        let origin = app.coordinate(withNormalizedOffset: .zero)
        origin.withOffset(CGVector(dx: long.frame.minX + 20, dy: long.frame.maxY - 10)).tap()
        XCTAssertFalse(element("reader.close", in: app).waitForExistence(timeout: 2), "a tap opened the reader\n\(app.debugDescription)")
        XCTAssertTrue(long.exists, "the chat is gone after the tap\n\(app.debugDescription)")
    }

    @MainActor
    func testEveryReplyOverTenLinesIsShownWhole() throws {
        let app = try launchPaired()
        let lineHeight = UIFont.preferredFont(forTextStyle: .body).lineHeight
        let cases = [
            (id: "message.out.seed-long-5", last: "第一条的末行"),
            (id: "message.out.seed-long-9", last: "没有运行的末行"),
        ]
        for (id, last) in cases {
            let bubble = element(id, in: app)
            XCTAssertTrue(bubble.waitForExistence(timeout: patience), "\(id) is not in the chat\n\(app.debugDescription)")
            // The whole text is in the bubble: taller than ten lines of text (the bubble's padding is 16 pt), and not a button.
            let lines = (bubble.frame.height - 16) / lineHeight
            XCTAssertGreaterThan(lines, 10, "\(id) is not taller than ten lines: \(bubble.frame)")
            XCTAssertNotEqual(bubble.elementType, .button, "\(id) is a button: \(bubble.frame)\n\(app.debugDescription)")
            XCTAssertTrue(bubble.label.contains(last), "\(id) lost its text: \(bubble.label)")
        }
    }

    /// A chat opened when its messages are loaded shows them at once: every part of the reply of one run and the answer
    /// after it are there at the first look, with no typing bubble, on the first open and on opening it again.
    @MainActor
    func testLoadedRepliesShowAtOnceWhenTheChatOpens() throws {
        let app = try launchPaired(opening: false)
        let row = element("chats.row.alfred", in: app)
        // The row previews the chat's last message once the stream's backlog, which brings them all at once, is in.
        let last = element("chats.last.alfred", in: app)
        let deadline = Date().addingTimeInterval(patience)
        func isLoaded() -> Bool { last.exists && !last.label.trimmingCharacters(in: .whitespaces).isEmpty }
        while !isLoaded(), Date() < deadline { usleep(200_000) }
        XCTAssertTrue(isLoaded(), "the chat's messages did not load\n\(app.debugDescription)")

        for open in ["first", "second"] {
            row.tap()
            XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience), "the chat did not open (\(open))")
            // At once: `exists`, not a wait, so a bubble that unfolds or waits on a typing pause is caught.
            let ids = ["seed-long-5", "seed-long-6", "seed-long-7", "seed-long-9"].map { "message.out." + $0 }
            let missing = ids.filter { !element($0, in: app).exists }
            XCTAssertTrue(missing.isEmpty, "not shown at once on the \(open) open: \(missing)\n\(app.debugDescription)")
            XCTAssertFalse(element("chat.typing", in: app).exists, "Alfred types on the \(open) open\n\(app.debugDescription)")
            element("chat.header.back", in: app).tap()
            XCTAssertTrue(row.waitForExistence(timeout: patience), "the list did not come back")
            // The chat is a while in the background before it opens again.
            sleep(2)
        }
    }

    // MARK: Pairing

    @MainActor
    private func launchPaired(opening: Bool = true) throws -> XCUIApplication {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-long-message and pass its pairing to run this test")
        }
        continueAfterFailure = false
        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing, opening: opening)
        guard opening else { return app }
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        return app
    }

    @MainActor
    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }
}
