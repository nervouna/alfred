import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-bot` (the bot 助手, on Haiku) and goes through the list of
/// chats: 对话 lists Alfred and 助手, a message sent in 助手's chat is answered there and not in Alfred's, and back on the
/// list Alfred's row has not changed. The second step calls the model once: a fraction of a cent. The bot's page, opened
/// from its chat's header, shows its settings and calls no model. The pairing comes from
/// `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to xcodebuild); without it the test skips itself.
///
/// The first message to a bot that has said nothing yet (`testTheFirstMessageStaysPutWhileTheReplyComesIn`, which needs a
/// stack with no message in 助手's chat: it runs before the test that sends one) calls the model too, with a reply of
/// three bubbles.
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
        let botRow = element("chats.row.helper", in: app)
        XCTAssertTrue(alfredRow.waitForExistence(timeout: patience), "no row for Alfred\n\(app.debugDescription)")
        XCTAssertTrue(botRow.waitForExistence(timeout: patience), "no row for 助手\n\(app.debugDescription)")
        XCTAssertTrue(alfredRow.label.contains("Alfred"), alfredRow.label)
        XCTAssertTrue(botRow.label.contains("助手"), botRow.label)
        XCTAssertLessThan(alfredRow.frame.minY, botRow.frame.minY, "Alfred is not the first row")
        let alfredBefore = alfredRow.label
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

        // Back on the list, Alfred's row is as it was, and the chat that was on screen has nothing unread.
        let back = element("chat.header.back", in: app)
        XCTAssertTrue(back.waitForExistence(timeout: patience), "no back button\n\(app.debugDescription)")
        back.tap()
        XCTAssertTrue(alfredRow.waitForExistence(timeout: patience), "the list did not come back\n\(app.debugDescription)")
        XCTAssertEqual(alfredRow.label, alfredBefore, "Alfred's row changed")
        XCTAssertTrue(botRow.label.contains("助手"), botRow.label)
        snapshot("bots-list-after")

        // Alfred's chat does not hold the reply.
        alfredRow.tap()
        XCTAssertTrue(element("chat.header.avatar", in: app).waitForExistence(timeout: patience), "no Alfred chat\n\(app.debugDescription)")
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        sleep(2)
        XCTAssertFalse(messageIds(in: app).contains(replyId), "the bot's reply is in Alfred's chat")
    }

    /// In a chat with nothing in it the list is shorter than the screen and sits at the bottom, so a row that changes height
    /// moves the owner's bubble. Sends the first message to 助手, asks for a reply of three bubbles and samples the owner's
    /// bubble while it comes in: it never moves down, and when the reply is in it has moved up by the height the rows below it
    /// gained. The step a sample can see is the one the list's typing bubble made when its gap to the reply took away 8 pt at
    /// once, which lasted the whole reply; a flash of one frame (the list scrolling to an end it had not laid out yet, which
    /// put the bubble 90 to 120 pt low) is shorter than a sample and is not seen here.
    @MainActor
    func testTheFirstMessageStaysPutWhileTheReplyComesIn() throws {
        let app = try launchPaired()
        element("chats.row.helper", in: app).tap()
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        XCTAssertTrue(messageIds(in: app).isEmpty, "助手's chat is not empty: this test needs a stack of its own\n\(app.debugDescription)")

        send("分三条消息回复，每条一句话。相邻两条之间单独写一行 <!-- split -->。内容依次是：打招呼、介绍自己、问我需要什么。", in: app)
        let owner = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier == 'message.pending' OR identifier BEGINSWITH 'message.in.'")).firstMatch
        let typing = element("chat.typing", in: app)
        XCTAssertTrue(owner.waitForExistence(timeout: patience), "the message was not shown\n\(app.debugDescription)")
        XCTAssertTrue(typing.waitForExistence(timeout: modelPatience), "Alfred never started typing\n\(app.debugDescription)")
        // The typing bubble has unfolded and the list has settled.
        var settled = typing.frame
        for _ in 0..<40 {
            usleep(100_000)
            let now = typing.frame
            if now == settled { break }
            settled = now
        }

        let replies = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'message.draft' OR identifier BEGINSWITH 'message.out.'"))
        // The part of the list below the owner's bubble: from its bottom to the lowest bubble of Alfred's.
        func below() -> CGFloat {
            let ownerBottom = owner.frame.maxY
            let lowest = replies.allElementsBoundByIndex.map(\.frame.maxY).max() ?? 0
            return max(lowest, typing.exists ? typing.frame.maxY : 0) - ownerBottom
        }
        let start = owner.frame.minY
        let startBelow = below()
        var previous = start
        var lowestY = start
        var worst: CGFloat = 0
        var samples = 0
        let deadline = Date().addingTimeInterval(modelPatience)
        while Date() < deadline {
            let y = owner.frame.minY
            worst = max(worst, y - previous)
            lowestY = max(lowestY, y)
            previous = y
            samples += 1
            if replies.count >= 3, !typing.exists { break }
        }
        usleep(500_000)
        let end = owner.frame.minY
        XCTAssertGreaterThanOrEqual(replies.count, 3, "the reply has fewer than three bubbles\n\(app.debugDescription)")
        XCTAssertGreaterThan(samples, 20, "too few samples to tell")
        // A point and a half is the typing bubble's height against the last bubble's, which is not a step the list makes.
        XCTAssertLessThanOrEqual(worst, 2, "the owner's bubble moved down by \(worst) pt between two samples (\(samples) samples, from \(start) to \(end))")
        XCTAssertLessThanOrEqual(end, start + 2, "the owner's bubble ended below where it began: \(start) to \(end)")
        let rise = start - end
        let gained = below() - startBelow
        XCTAssertEqual(rise, gained, accuracy: 6, "the owner's bubble rose by \(rise) pt, the rows below it gained \(gained) pt")
    }

    /// 助手's page opens from its chat's header and shows its settings, read-only; back returns to the chat. No model call.
    @MainActor
    func testTheBotsPageShowsItsSettings() throws {
        let app = try launchPaired()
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
