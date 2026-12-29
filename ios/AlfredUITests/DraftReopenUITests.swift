import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-draft` and leaves and reopens Alfred's chat while Alfred is
/// writing a reply of many parts: the parts written before the chat opened show at once, and only what comes after is
/// paced. The seed holds a chat run that never ends and publishes a part of its reply every second, so the test runs no
/// model; it spends nothing and changes nothing. Use a stack of its own: its run stays running, which other chat tests do
/// not expect, and uninstall the app before each run: an app paired with this stack unpairs through the chat's menu, and
/// the parts arriving every second dismissed its confirmation sheet. The pairing comes from the environment variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to
/// xcodebuild); without it the test skips itself.
final class DraftReopenUITests: XCTestCase {
    private let patience: TimeInterval = 30

    @MainActor
    func testPartsWrittenBeforeTheChatOpensShowAtOnce() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-draft and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")

        // Alfred has shown eight parts on this screen and is writing more.
        var latest = -1
        let deadline = Date().addingTimeInterval(patience)
        while latest < 7, Date() < deadline {
            usleep(250_000)
            latest = try shownParts(in: app).max() ?? -1
        }
        XCTAssertGreaterThanOrEqual(latest, 7, "the seeded run's parts did not show: is the stack running with --seed-draft?\n\(app.debugDescription)")

        let backID = "chat.header.back"
        let backButtons = app.buttons.matching(NSPredicate(format: "identifier == %@", backID))
        XCTAssertEqual(backButtons.count, 1, "expected exactly one chat back button")
        let back = backButtons.element
        XCTAssertEqual(back.identifier, backID)
        XCTAssertEqual(back.label, "返回")
        let center = try backButtonCenter(of: back, in: app)
        let beforeTap = try shownParts(in: app)
        latest = max(latest, try XCTUnwrap(beforeTap.max(), "the draft vanished before leaving the chat"))
        let wasHittable = back.isHittable
        XCTContext.runActivity(named: "Tap the back button center (isHittable=\(wasHittable))") { _ in
            center.tap()
        }
        let row = element("chats.row.alfred", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: patience), "the list did not come back")
        XCTAssertFalse(element(backID, in: app).exists, "the chat's back button is still on the list")
        XCTAssertTrue(element("composer", in: app).waitForNonExistence(timeout: patience), "the composer stayed on the list")
        row.tap()
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience), "the chat did not open again")
        // The list opens at its end, so the parts before are off the screen: the newest part it shows is the check.
        let shown = try shownParts(in: app)
        XCTAssertFalse(shown.isEmpty, "no part of the draft showed when the chat opened again\n\(app.debugDescription)")
        let newest = shown.max() ?? -1
        XCTAssertGreaterThanOrEqual(newest, latest, "part \(latest) was shown before the chat closed, and only \(newest) when it opened again\n\(app.debugDescription)")
    }

    @MainActor
    private func backButtonCenter(of back: XCUIElement, in app: XCUIApplication) throws -> XCUICoordinate {
        let frame = try XCTUnwrap(settledFrame(of: back), "the back button did not settle")
        let bar = element("chat.header.bar", in: app).frame
        XCTAssertEqual(frame.width, 44, accuracy: 1)
        XCTAssertEqual(frame.height, 44, accuracy: 1)
        XCTAssertTrue(app.frame.contains(frame), "the back button is off screen: \(frame)")
        XCTAssertTrue(bar.insetBy(dx: -1, dy: -1).contains(frame), "the back button is outside the header: \(frame) in \(bar)")
        XCTAssertLessThan(frame.midX, bar.midX)
        XCTAssertEqual(frame.midY, bar.midY, accuracy: 1)
        let center = back.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let point = center.screenPoint
        XCTAssertEqual(point.x, frame.midX, accuracy: 1)
        XCTAssertEqual(point.y, frame.midY, accuracy: 1)
        return center
    }

    @MainActor
    private func settledFrame(of back: XCUIElement) -> CGRect? {
        let deadline = Date().addingTimeInterval(patience)
        var previous: CGRect?
        repeat {
            if let snapshot = try? back.snapshot(), snapshot.isEnabled, !snapshot.frame.isEmpty {
                if snapshot.frame == previous { return snapshot.frame }
                previous = snapshot.frame
            } else {
                previous = nil
            }
            usleep(150_000)
        } while Date() < deadline
        XCTAssertTrue(back.exists, "the back button is missing")
        XCTAssertTrue(back.isEnabled, "the back button is disabled")
        return nil
    }

    /// The indexes of the draft's parts on screen (`message.draft` is the first, `message.draft.<n>` the others), read
    /// from one snapshot: a query per element takes long enough for paced parts to come out meanwhile.
    @MainActor
    private func shownParts(in app: XCUIApplication) throws -> [Int] {
        func identifiers(in snapshot: any XCUIElementSnapshot) -> [String] {
            [snapshot.identifier] + snapshot.children.flatMap { identifiers(in: $0) }
        }
        return try identifiers(in: app.snapshot()).compactMap { identifier in
            if identifier == "message.draft" { return 0 }
            guard identifier.hasPrefix("message.draft.") else { return nil }
            return Int(identifier.dropFirst("message.draft.".count))
        }
    }

    @MainActor
    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }
}
