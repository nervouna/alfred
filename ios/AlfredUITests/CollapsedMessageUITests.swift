import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-long-message` and looks at a long message of Alfred's: the chat
/// shows it cut off at about ten lines, a tap opens the whole message in a full-screen reader, and the reader's close button
/// returns to the chat. A short message does not react to a tap. It runs no model. The pairing comes from the environment
/// variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to xcodebuild); without it the test skips itself.
///
/// The long message is 24 paragraphs `第 n 段` and a last one, `最后一行`. After it the seed has a reply of three parts of one
/// run (the first 12 to 14 lines, ending in `第一条的末行`) and an answer with no run of 11 to 13 lines (ending in
/// `没有运行的末行`): taller than ten lines, and still whole, because a bubble is cut only past ten lines plus a margin
/// (five for the answer, twenty for a part).
final class CollapsedMessageUITests: XCTestCase {
    private let patience: TimeInterval = 30
    private let lastLine = "最后一行"

    @MainActor
    func testALongMessageCollapsesAndOpensInTheReader() throws {
        let app = try launchPaired()
        let long = element("message.out.seed-long-3", in: app)
        let short = element("message.out.seed-long-2", in: app)
        XCTAssertTrue(long.waitForExistence(timeout: patience), "the long message is not in the chat\n\(app.debugDescription)")
        XCTAssertTrue(short.exists, "the short message is not in the chat\n\(app.debugDescription)")

        // Collapsed: the bubble is about ten lines high (a body line is ~20 pt; 24 paragraphs are far taller), its text
        // keeps the whole message for VoiceOver, and its last line is not a separate thing on screen.
        XCTAssertLessThan(long.frame.height, 300, "the long message is not collapsed: \(long.frame)")
        XCTAssertGreaterThan(long.frame.height, 150, "the collapsed message is too short: \(long.frame)")
        XCTAssertTrue(long.label.contains(lastLine), "the collapsed message lost its text: \(long.label)")
        assertLastLineIsCut(of: long, in: app)

        // A message that is not collapsed does not react to a tap.
        short.tap()
        XCTAssertFalse(close(in: app).waitForExistence(timeout: 2), "a short message opened the reader\n\(app.debugDescription)")

        // A tap opens the reader, where the last line can be reached by scrolling.
        long.tap()
        let close = close(in: app)
        XCTAssertTrue(close.waitForExistence(timeout: patience), "the reader did not open\n\(app.debugDescription)")
        XCTAssertTrue(element("reader.copy", in: app).exists, "the reader has no copy button\n\(app.debugDescription)")
        // The chat behind the reader stays in the accessibility tree: look in the reader's own scroll view.
        let reader = app.scrollViews["reader.scroll"]
        XCTAssertTrue(reader.waitForExistence(timeout: patience), "the reader has no scroll view\n\(app.debugDescription)")
        let last = reader.staticTexts[lastLine]
        for _ in 0..<8 where !(last.exists && last.isHittable) {
            reader.swipeUp()
        }
        XCTAssertTrue(last.exists && last.isHittable, "the last line is not reachable in the reader\n\(app.debugDescription)")

        // Closing returns to the chat.
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: patience), "the reader stayed open\n\(app.debugDescription)")
        XCTAssertTrue(long.waitForExistence(timeout: patience), "the chat did not return\n\(app.debugDescription)")
        assertLastLineIsCut(of: long, in: app)
    }

    @MainActor
    func testABubbleIsNotCutForAFewHiddenLines() throws {
        let app = try launchPaired()
        let lineHeight = UIFont.preferredFont(forTextStyle: .body).lineHeight
        let cases = [
            (id: "message.out.seed-long-5", last: "第一条的末行"),
            (id: "message.out.seed-long-9", last: "没有运行的末行"),
        ]
        for (id, last) in cases {
            let bubble = element(id, in: app)
            XCTAssertTrue(bubble.waitForExistence(timeout: patience), "\(id) is not in the chat\n\(app.debugDescription)")
            // The whole text is in the bubble: taller than ten lines of text (the bubble's padding is 16 pt), and not a button,
            // which a cut bubble is.
            let lines = (bubble.frame.height - 16) / lineHeight
            print("bubble \(id): height \(bubble.frame.height) pt, \(lines) body lines")
            XCTAssertGreaterThan(lines, 10, "\(id) is not taller than ten lines: \(bubble.frame)")
            XCTAssertNotEqual(bubble.elementType, .button, "\(id) is cut: \(bubble.frame)\n\(app.debugDescription)")
            XCTAssertTrue(bubble.label.contains(last), "\(id) lost its text: \(bubble.label)")
            // A tap does not open the reader. It lands at the bubble's left edge: the avatar hangs over the middle of the
            // top of the list, and a bubble that sits there would take the tap.
            let origin = app.coordinate(withNormalizedOffset: .zero)
            // The part of the bubble between the header's avatar (above 270 pt) and the composer (below 700 pt).
            let y = min(max(bubble.frame.midY, max(bubble.frame.minY + 10, 270)), min(bubble.frame.maxY - 10, 700))
            origin.withOffset(CGVector(dx: bubble.frame.minX + 20, dy: y)).tap()
            XCTAssertFalse(close(in: app).waitForExistence(timeout: 2), "\(id) opened the reader\n\(app.debugDescription)")
            XCTAssertFalse(element("profile.page", in: app).exists, "the tap on \(id) opened the profile\n\(app.debugDescription)")
            XCTAssertTrue(bubble.exists, "the chat is gone after the tap on \(id)\n\(app.debugDescription)")
        }
    }

    /// The cut-off text stays in the accessibility tree, but below the bubble's bottom edge, where it is not drawn.
    @MainActor
    private func assertLastLineIsCut(of bubble: XCUIElement, in app: XCUIApplication) {
        let last = app.staticTexts[lastLine]
        XCTAssertTrue(!last.exists || last.frame.minY >= bubble.frame.maxY, "the last line is inside the bubble: \(last.frame), \(bubble.frame)\n\(app.debugDescription)")
    }

    @MainActor
    private func close(in app: XCUIApplication) -> XCUIElement {
        element("reader.close", in: app)
    }

    // MARK: Pairing

    @MainActor
    private func launchPaired() throws -> XCUIApplication {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-long-message and pass its pairing to run this test")
        }
        continueAfterFailure = false
        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        return app
    }

    @MainActor
    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }
}
