import XCTest

/// Shares a photo from the Photos app to Alfred through the Share Extension, against a running `scripts/app-dev.ts`
/// (`ALFRED_PAIRING`; the tests skip themselves without it). The simulator needs a photo in its library:
/// `xcrun simctl addmedia <udid> <image>`. The extension reads the app's pairing from the keychain, so the app pairs
/// first, except in the test of the case without a pairing. The message goes to the model, which costs a fraction of
/// a cent.
///
/// The Photos app is not ours: the test finds its controls by identifier where it can, and only the first-run
/// "Continue" button is found by its name.
@MainActor
final class ShareUITests: XCTestCase {
    private let patience: TimeInterval = 30

    func testAPhotoSharedFromPhotosArrivesAsAMessageWithItsFile() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }
        let knownChips = Set(fileChipIds(in: app))

        // The newest photo, shared to Alfred.
        let photos = openShareSheetForTheNewestPhoto()

        // The sheet shows the image and a note field; the note goes with the file.
        let note = photos.textFields["share.note"]
        XCTAssertTrue(note.waitForExistence(timeout: patience), "the share sheet did not load the image\n\(photos.debugDescription)")
        let marker = "分享测试 " + UUID().uuidString.prefix(6).lowercased()
        tapWhenSettled(note, in: photos)
        note.typeText(marker)
        XCTAssertTrue(wait(timeout: patience) { note.value as? String == marker }, "the extension did not keep the note")
        let send = photos.buttons["share.send"]
        XCTAssertTrue(send.waitForExistence(timeout: patience), "the share sheet has no send button")
        XCTAssertTrue(send.isEnabled)
        XCTAssertEqual(send.label, "发送")
        tapWhenSettled(send, in: photos)
        XCTAssertTrue(send.waitForNonExistence(timeout: patience), "the share sheet did not close\n\(photos.debugDescription)")
        XCTAssertTrue(note.waitForNonExistence(timeout: patience), "the note field stayed after sending")

        // In the app the message is there once the stream has it, with the file.
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: patience), "Alfred did not return to the foreground")
        let message = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND label == %@", marker)).firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: patience), "the shared message did not arrive\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { fileChipIds(in: app).contains { !knownChips.contains($0) && $0.hasPrefix("file.chip.inbox/") } },
                      "the message has no file\n\(app.debugDescription)")
    }

    /// Without a pairing the sheet says to pair first, and closes.
    func testWithoutAPairingTheSheetAsksToPairFirst() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        unpairIfPaired(app)

        let photos = openShareSheetForTheNewestPhoto()
        let text = photos.staticTexts["share.needsPairing"]
        XCTAssertTrue(text.waitForExistence(timeout: patience), "the sheet did not ask to pair\n\(photos.debugDescription)")
        XCTAssertEqual(text.label, "请先在 Alfred 里完成配对")
        XCTAssertFalse(photos.buttons["share.send"].exists, "there is nothing to send")
        let close = photos.buttons["share.cancel"]
        XCTAssertTrue(close.waitForExistence(timeout: patience), "the pairing prompt has no close button")
        XCTAssertEqual(close.label, "关闭")
        tapWhenSettled(close, in: photos)
        XCTAssertTrue(close.waitForNonExistence(timeout: patience), "the sheet did not close\n\(photos.debugDescription)")
        XCTAssertTrue(text.waitForNonExistence(timeout: patience), "the pairing prompt stayed after closing")
    }

    // MARK: Photos

    /// Opens the share sheet of the newest photo in the Photos app and taps Alfred in it. Returns the Photos app, which
    /// hosts the extension's sheet.
    private func openShareSheetForTheNewestPhoto() -> XCUIApplication {
        let photos = XCUIApplication(bundleIdentifier: "com.apple.mobileslideshow")
        photos.launch()
        XCTAssertTrue(photos.wait(for: .runningForeground, timeout: patience), "Photos did not launch in the foreground")
        let proceed = photos.buttons.matching(NSPredicate(format: "label IN {'Continue', '继续'}")).firstMatch
        // Photos resumes where it was left: on a photo opened by an earlier run, or on the library.
        let share = photos.buttons["PUOneUpBarButtonItemIdentifierShare"]
        let grid = photos.images.matching(identifier: "PXGGridLayout-Info")
        var continued = false
        var selected = false
        var count = 0
        var previous: CGRect?
        let opened = wait(timeout: 3 * patience) {
            guard photos.state == .runningForeground else {
                previous = nil
                return false
            }
            if proceed.exists {
                guard !continued else { return false }
                tapWhenSettled(proceed, in: photos)
                continued = true
                XCTAssertTrue(proceed.waitForNonExistence(timeout: patience), "Photos did not dismiss Continue")
                previous = nil
                return false
            }
            if share.exists { return tappableFrame(share, in: photos) != nil }
            guard !selected else { return false }
            let thumbnails = grid.allElementsBoundByIndex
            guard let newest = thumbnails.last, let frame = tappableFrame(newest, in: photos) else {
                previous = nil
                return false
            }
            let settled = thumbnails.count == count && frame == previous
            count = thumbnails.count
            previous = frame
            guard settled, !proceed.exists, !share.exists, grid.count == count,
                  tappableFrame(newest, in: photos) == frame else { return false }
            newest.tap()
            selected = true
            return false
        }
        XCTAssertTrue(opened, selected ? "the newest photo did not open" : "the library is empty or the newest thumbnail never settled")
        XCTAssertTrue(share.waitForExistence(timeout: patience), "no share button\n\(photos.debugDescription)")
        tapWhenSettled(share, in: photos)
        let alfred = photos.cells.matching(identifier: "shareCell").matching(NSPredicate(format: "label == 'Alfred'")).firstMatch
        XCTAssertTrue(alfred.waitForExistence(timeout: patience), "Alfred is not in the share sheet\n\(photos.debugDescription)")
        tapWhenSettled(alfred, in: photos)
        return photos
    }

    private func tappableFrame(_ control: XCUIElement, in photos: XCUIApplication) -> CGRect? {
        guard let snapshot = try? control.snapshot(), snapshot.isEnabled, !snapshot.frame.isEmpty,
              photos.frame.contains(snapshot.frame), control.isHittable else { return nil }
        return snapshot.frame
    }

    private func tapWhenSettled(_ control: XCUIElement, in photos: XCUIApplication) {
        var previous: CGRect?
        let settled = wait(timeout: patience) {
            let frame = tappableFrame(control, in: photos)
            defer { previous = frame }
            return frame != nil && frame == previous
        }
        guard settled else {
            XCTFail("the Photos control did not settle or become tappable")
            return
        }
        control.tap()
    }

    // MARK: The app

    /// The identifiers of the file chips on screen.
    private func fileChipIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'file.chip.'"))
            .allElementsBoundByIndex.map(\.identifier)
    }

    /// The identifiers of the stored messages on screen: `message.in.<id>` or `message.out.<id>`.
    private func messageIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.'"))
            .allElementsBoundByIndex.map(\.identifier)
            .filter { $0.hasPrefix("message.in.") || $0.hasPrefix("message.out.") }
    }

    /// Polls `condition` until it holds or `timeout` passes.
    private func wait(timeout: TimeInterval, until condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            usleep(250_000)
        }
        return condition()
    }

    /// Returns once `value` has stayed the same for a second.
    private func waitUntilStable(_ value: () -> Int) {
        var last = value()
        var steady = 0
        let deadline = Date().addingTimeInterval(patience)
        while steady < 4, Date() < deadline {
            usleep(250_000)
            let now = value()
            steady = now == last ? steady + 1 : 0
            last = now
        }
    }
}
