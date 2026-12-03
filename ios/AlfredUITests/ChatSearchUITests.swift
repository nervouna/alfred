import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-bot --seed-chat` and searches the chats from the list: a word of
/// an old message finds it, a tap on the result opens Alfred's chat with that message on screen, back shows the query and
/// the results as they were, a query with no match shows the system's empty state, and clearing the query brings the chats
/// back. It opens two messages: Alfred's #104, which has a `runId` (`--seed-chat` gives the replies #100 to #200 one, three
/// to a run, so #104 is the second of its run and its row in the list is not `m-seed-104`), and the owner's #151, which
/// has none. No model is called. The pairing comes from `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to
/// xcodebuild); without it the test skips itself.
///
/// When `ALFRED_SHOTS` names a directory (pass `TEST_RUNNER_ALFRED_SHOTS`), the test saves screenshots of the results and of
/// the chat just after a tap there.
final class ChatSearchUITests: XCTestCase {
    private let patience: TimeInterval = 30

    @MainActor
    func testAWordOfAnOldMessageFindsItAndATapOpensItInItsPlace() throws {
        let app = try launchPaired()

        search("#104 Alfred", in: app)
        let result = element("chats.result.alfred.m-seed-104", in: app)
        XCTAssertTrue(result.waitForExistence(timeout: patience), "no result for #104\n\(app.debugDescription)")
        XCTAssertTrue(result.label.contains("#104"), result.label)
        snapshot("chat-search-results")

        result.tap()
        // The row is tinted for about a second and a half once the list has seen it: shot at once.
        snapshot("chat-search-after-tap")
        // #104 is a message of a run, and the second of it: its row in the list is not its item's id.
        assertOnScreen("message.out.seed-104", in: app)

        // Back shows the query and the results as they were.
        let back = element("chat.header.back", in: app)
        XCTAssertTrue(back.waitForExistence(timeout: patience), "no back button\n\(app.debugDescription)")
        back.tap()
        XCTAssertTrue(element("chats.result.alfred.m-seed-104", in: app).waitForExistence(timeout: patience), "the results did not come back\n\(app.debugDescription)")
        XCTAssertEqual(searchField(in: app).value as? String, "#104 Alfred")

        // An owner's message, which has no run.
        replaceQuery("#151 我的消息", in: app)
        let owner = element("chats.result.alfred.m-seed-151", in: app)
        XCTAssertTrue(owner.waitForExistence(timeout: patience), "no result for #151\n\(app.debugDescription)")
        owner.tap()
        assertOnScreen("message.in.seed-151", in: app)
    }

    @MainActor
    func testAQueryWithNoMatchAndClearingIt() throws {
        let app = try launchPaired()

        search("zzqqxx", in: app)
        let empty = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'zzqqxx' AND NOT (elementType == 'searchField')")).firstMatch
        XCTAssertTrue(empty.waitForExistence(timeout: patience), "no empty state\n\(app.debugDescription)")
        XCTAssertFalse(element("chats.row.alfred", in: app).exists, "the chats show under a query")

        replaceQuery("", in: app)
        XCTAssertTrue(element("chats.row.alfred", in: app).waitForExistence(timeout: patience), "the chats did not come back\n\(app.debugDescription)")
        XCTAssertTrue(element("chats.row.helper", in: app).exists)
    }

    // MARK: Helpers

    /// Whether a message's row is between the bars: below the header and above the composer.
    @MainActor
    private func assertOnScreen(_ identifier: String, in app: XCUIApplication) {
        let row = element(identifier, in: app)
        XCTAssertTrue(row.waitForExistence(timeout: patience), "\(identifier) is not in the chat\n\(app.debugDescription)")
        let composer = element("composer", in: app)
        XCTAssertTrue(composer.waitForExistence(timeout: patience))
        let deadline = Date().addingTimeInterval(patience)
        var frame = row.frame
        while Date() < deadline {
            frame = row.frame
            if frame.minY > 120, frame.maxY < composer.frame.minY { return }
            usleep(200_000)
        }
        XCTFail("\(identifier) is not on screen: \(frame), composer at \(composer.frame.minY)")
    }

    @MainActor
    private func searchField(in app: XCUIApplication) -> XCUIElement {
        app.searchFields.firstMatch
    }

    /// Opens the search and types a query.
    @MainActor
    private func search(_ query: String, in app: XCUIApplication) {
        let field = searchField(in: app)
        if !field.waitForExistence(timeout: 3) {
            let button = app.buttons["搜索"].exists ? app.buttons["搜索"] : app.buttons["Search"]
            XCTAssertTrue(button.waitForExistence(timeout: patience), "no search\n\(app.debugDescription)")
            button.tap()
        }
        XCTAssertTrue(field.waitForExistence(timeout: patience), "no search field\n\(app.debugDescription)")
        field.tap()
        field.typeText(query)
    }

    /// Replaces what is in the search field; the list of chats is on screen again.
    @MainActor
    private func replaceQuery(_ query: String, in app: XCUIApplication) {
        let field = searchField(in: app)
        XCTAssertTrue(field.waitForExistence(timeout: patience), "no search field\n\(app.debugDescription)")
        field.tap()
        let current = (field.value as? String) ?? ""
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count))
        if !query.isEmpty { field.typeText(query) }
    }

    @MainActor
    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    /// Saves a screenshot of the app when `ALFRED_SHOTS` names a directory.
    @MainActor
    private func snapshot(_ name: String) {
        guard let directory = ProcessInfo.processInfo.environment["ALFRED_SHOTS"], !directory.isEmpty else { return }
        let folder = URL(fileURLWithPath: directory, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: folder.appending(path: name + ".png"))
    }

    // MARK: Pairing

    @MainActor
    private func launchPaired() throws -> XCUIApplication {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-bot --seed-chat and pass its pairing to run this test")
        }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        unpairIfPaired(app)
        UIPasteboard.general.string = pairing
        let paste = app.buttons["粘贴配对信息"]
        XCTAssertTrue(paste.waitForExistence(timeout: patience), "the pairing screen has no paste button\n\(app.debugDescription)")
        paste.tap()
        XCTAssertTrue(app.tabBars.buttons["对话"].waitForExistence(timeout: patience), "the chat tab did not appear\n\(app.debugDescription)")
        showTheList(app)
        return app
    }

    /// Alfred's chat is on screen first; when the bots load, the tab shows the list with that chat pushed on it, and back
    /// goes to the list. Waits for the list or for that pushed chat and goes back to the list.
    @MainActor
    private func showTheList(_ app: XCUIApplication) {
        let row = element("chats.row.alfred", in: app)
        let back = element("chat.header.back", in: app)
        let deadline = Date().addingTimeInterval(patience)
        while Date() < deadline, !row.exists, !back.exists {
            usleep(100_000)
        }
        if back.exists { back.tap() }
        XCTAssertTrue(row.waitForExistence(timeout: patience), "no list of chats\n\(app.debugDescription)")
    }

    /// Leaves the app on the pairing screen. A paired app that shows the list opens Alfred's chat first, whose menu has the
    /// 取消配对 item.
    @MainActor
    private func unpairIfPaired(_ app: XCUIApplication) {
        let paste = app.buttons["粘贴配对信息"]
        let tab = app.tabBars.buttons["对话"]
        let repair = app.buttons["重新配对"]
        let deadline = Date().addingTimeInterval(patience)
        while Date() < deadline, !paste.exists, !tab.exists, !repair.exists {
            usleep(100_000)
        }
        if repair.exists {
            repair.tap()
        } else if tab.exists {
            let row = element("chats.row.alfred", in: app)
            if row.waitForExistence(timeout: 3) { row.tap() }
            let more = app.buttons["更多"]
            XCTAssertTrue(more.waitForExistence(timeout: patience), "no menu button\n\(app.debugDescription)")
            more.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            let item = app.buttons["取消配对"]
            XCTAssertTrue(item.waitForExistence(timeout: patience), "no 取消配对 in the menu\n\(app.debugDescription)")
            item.tap()
            let confirm = app.sheets.buttons["取消配对"]
            XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation sheet\n\(app.debugDescription)")
            confirm.tap()
        }
        XCTAssertTrue(paste.waitForExistence(timeout: patience), "the app did not return to pairing\n\(app.debugDescription)")
    }
}
