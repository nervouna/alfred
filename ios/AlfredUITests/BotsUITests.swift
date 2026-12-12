import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-bot` (the bot 助手, on Haiku) and goes through the list of
/// chats: 对话 lists Alfred and one row 「Bots」, which opens the bots' list with 助手 in it, a message sent in 助手's chat
/// is answered there and not in Alfred's, and back on the list Alfred's row has not changed. A reply that arrives in 助手's
/// chat while the owner is elsewhere is counted on the 「Bots」 row and not on Alfred's. The second step and the unread
/// test call the model once each: a fraction of a cent. The bot's page, opened from its chat's header, shows its
/// settings and calls no model. The pairing comes from
/// `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to xcodebuild); without it the test skips itself.
///
/// When `ALFRED_SHOTS` names a directory (pass `TEST_RUNNER_ALFRED_SHOTS`), the test saves screenshots of the list and of
/// 助手's chat there.
final class BotsUITests: XCTestCase {
    private let patience: TimeInterval = 30
    private let modelPatience: TimeInterval = 120

    @MainActor
    func testTheListHoldsAlfredAndTheBotAndTheBotsChatIsItsOwn() throws {
        let app = try launchPaired()
        let alfredRow = element("chats.row.alfred", in: app)
        let botsRow = element("chats.bots", in: app)
        XCTAssertTrue(alfredRow.waitForExistence(timeout: patience), "no row for Alfred\n\(app.debugDescription)")
        XCTAssertTrue(botsRow.waitForExistence(timeout: patience), "no Bots row\n\(app.debugDescription)")
        XCTAssertTrue(alfredRow.label.contains("Alfred"), alfredRow.label)
        XCTAssertLessThan(alfredRow.frame.minY, botsRow.frame.minY, "Alfred is not the first row")
        let alfredBefore = alfredRow.label
        snapshot("chats-root")

        botsRow.tap()
        let botRow = element("chats.row.helper", in: app)
        XCTAssertTrue(botRow.waitForExistence(timeout: patience), "no row for 助手\n\(app.debugDescription)")
        XCTAssertTrue(botRow.label.contains("助手"), botRow.label)
        XCTAssertTrue(app.navigationBars["Bots"].exists, "the bots' list has no title\n\(app.debugDescription)")
        snapshot("bots-list")

        // 助手's chat: its own header, composer and nothing said yet.
        botRow.tap()
        let title = element("chat.header.title", in: app)
        XCTAssertTrue(title.waitForExistence(timeout: patience), "no bot header\n\(app.debugDescription)")
        XCTAssertTrue(title.label.contains("助手"), title.label)
        XCTAssertFalse(element("chat.header.avatar", in: app).exists, "the butler is in a bot's chat")
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        let before = messageIds(in: app)

        send("用一句话介绍你自己", in: app)
        let reply = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'message.out.' AND NOT (identifier IN %@)", before)).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: modelPatience), "助手 did not answer\n\(app.debugDescription)")
        XCTAssertFalse(reply.label.isEmpty)
        let replyId = reply.identifier
        snapshot("bots-chat")

        // Back on the bots' list, and back again on the list of chats, Alfred's row is as it was, and the chat that was
        // on screen has nothing unread.
        let back = element("chat.header.back", in: app)
        XCTAssertTrue(back.waitForExistence(timeout: patience), "no back button\n\(app.debugDescription)")
        back.tap()
        XCTAssertTrue(botRow.waitForExistence(timeout: patience), "the bots' list did not come back\n\(app.debugDescription)")
        XCTAssertFalse(element("chats.unread.helper", in: app).exists, "the open chat is unread")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(alfredRow.waitForExistence(timeout: patience), "the list did not come back\n\(app.debugDescription)")
        XCTAssertEqual(alfredRow.label, alfredBefore, "Alfred's row changed")
        XCTAssertFalse(element("chats.bots.unread", in: app).exists, "the bot's reply was seen in its chat")

        // Alfred's chat does not hold the reply.
        alfredRow.tap()
        XCTAssertTrue(element("chat.header.avatar", in: app).waitForExistence(timeout: patience), "no Alfred chat\n\(app.debugDescription)")
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        sleep(2)
        XCTAssertFalse(messageIds(in: app).contains(replyId), "the bot's reply is in Alfred's chat")
    }

    /// The root of 对话 holds Alfred's row and 「Bots」 and no bot's row. A reply that arrives in 助手's chat while the owner
    /// is on the lists, with nothing sent to Alfred, is a 1 on 「Bots」 and nothing on Alfred's row. One model call.
    @MainActor
    func testABotsUnreadReplyShowsOnTheBotsRowAndNotOnAlfreds() throws {
        let app = try launchPaired()
        XCTAssertTrue(element("chats.row.alfred", in: app).exists)
        XCTAssertTrue(element("chats.bots", in: app).waitForExistence(timeout: patience), "no Bots row\n\(app.debugDescription)")
        XCTAssertFalse(element("chats.row.helper", in: app).exists, "a bot's row is on the root")
        XCTAssertFalse(element("chats.bots.unread", in: app).exists)

        // Ask 助手 and leave its chat at once, before the reply: it arrives while the owner is on the lists.
        element("chats.bots", in: app).tap()
        element("chats.row.helper", in: app).tap()
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        send("只回复一个字：好", in: app)
        let back = element("chat.header.back", in: app)
        back.tap()
        XCTAssertTrue(element("chats.row.helper", in: app).waitForExistence(timeout: patience))
        app.navigationBars.buttons.element(boundBy: 0).tap()

        let unread = element("chats.bots.unread", in: app)
        XCTAssertTrue(unread.waitForExistence(timeout: modelPatience), "no badge on Bots\n\(app.debugDescription)")
        XCTAssertEqual(unread.label, "1", unread.label)
        XCTAssertFalse(element("chats.unread.alfred", in: app).exists, "Alfred's row has a badge")
        XCTAssertFalse(element("chats.row.helper", in: app).exists, "a bot's row is on the root")
        snapshot("chats-root-unread")
    }

    /// 助手's page opens from its chat's header and shows its settings, read-only; back returns to the chat. No model call.
    @MainActor
    func testTheBotsPageShowsItsSettings() throws {
        let app = try launchPaired()
        let botsRow = element("chats.bots", in: app)
        XCTAssertTrue(botsRow.waitForExistence(timeout: patience), "no Bots row\n\(app.debugDescription)")
        botsRow.tap()
        let botRow = element("chats.row.helper", in: app)
        XCTAssertTrue(botRow.waitForExistence(timeout: patience), "no row for 助手\n\(app.debugDescription)")
        botRow.tap()
        let title = element("chat.header.title", in: app)
        XCTAssertTrue(title.waitForExistence(timeout: patience), "no bot header\n\(app.debugDescription)")
        title.tap()

        let page = element("bot.page", in: app)
        XCTAssertTrue(page.waitForExistence(timeout: patience), "the bot's page did not open\n\(app.debugDescription)")
        XCTAssertTrue(element("bot.page.name", in: app).label.contains("助手"), "no name on the page")
        let model = element("bot.page.model", in: app)
        XCTAssertTrue(model.waitForExistence(timeout: patience), "no model on the page\n\(app.debugDescription)")
        XCTAssertTrue(model.label.contains("haiku"), model.label)
        let budget = element("bot.page.budget", in: app)
        XCTAssertTrue(budget.exists, "no budget on the page")
        XCTAssertTrue(budget.label.contains("$0.50"), budget.label)
        let tools = element("bot.page.tools", in: app)
        XCTAssertTrue(tools.exists, "no tools on the page")
        XCTAssertTrue(tools.label.contains("无"), tools.label)
        let instructions = element("bot.page.instructions", in: app)
        XCTAssertTrue(instructions.exists, "no instructions on the page\n\(app.debugDescription)")
        XCTAssertGreaterThan(instructions.frame.height, 0, "the instructions are empty")
        snapshot("bot-page")

        // Back returns to the chat, which is 助手's.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(element("chat.header.title", in: app).waitForExistence(timeout: patience), "back did not return to the chat\n\(app.debugDescription)")
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
    }

    // MARK: Helpers

    @MainActor
    private func send(_ text: String, in app: XCUIApplication) {
        let field = element("composer", in: app)
        field.tap()
        field.typeText(text)
        app.buttons["发送"].tap()
    }

    @MainActor
    private func messageIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.'"))
            .allElementsBoundByIndex.map(\.identifier)
            .filter { $0.hasPrefix("message.in.") || $0.hasPrefix("message.out.") }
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
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-bot and pass its pairing to run this test")
        }
        continueAfterFailure = false
        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing, opening: false)
        showTheList(app)
        return app
    }

    /// Waits for the list of chats, the 对话 tab's root, and goes back to it from a chat that is pushed on it.
    @MainActor
    private func showTheList(_ app: XCUIApplication) {
        let row = element("chats.row.alfred", in: app)
        let back = element("chat.header.back", in: app)
        if !row.waitForExistence(timeout: patience), back.exists { back.tap() }
        XCTAssertTrue(row.waitForExistence(timeout: patience), "no list of chats\n\(app.debugDescription)")
    }
}
