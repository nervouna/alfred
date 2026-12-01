import XCTest

/// Pairs the app with a running `scripts/app-dev.ts --seed-bot --seed-watcher --watcher-fixture <file>` (the file holds
/// `{"price": 42}`, so no check touches the network and none fails) and works the watchers: the 任务 tab lists Alfred's
/// watcher 示例价格 and 助手's watcher 助手的价格 under 监视器; Alfred's opens, pauses (已暂停) and resumes; 助手's page, opened
/// from its chat's header, lists its watcher, which is deleted through the confirmation and is gone from the page and the
/// 任务 tab, while Alfred's stays. No model call. The pairing comes from `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING`
/// to xcodebuild); without it the tests skip themselves. The delete uses up the seeded watcher: a new stack every run.
final class WatchersUITests: XCTestCase {
    private let patience: TimeInterval = 30

    @MainActor
    func testWatchersArePausedResumedAndDeleted() throws {
        let app = try launchPaired()

        // The 任务 tab lists both watchers under 监视器.
        openTab("任务", in: app)
        XCTAssertTrue(element("watchers.section", in: app).waitForExistence(timeout: patience), "no 监视器 section\n\(app.debugDescription)")
        let alfredRow = try watcherRow(titled: "示例价格", in: app)
        let botRow = try watcherRow(titled: "助手的价格", in: app)
        XCTAssertTrue(botRow.label.contains("助手"), "the bot's watcher carries no tag: \(botRow.label)")
        XCTAssertTrue(alfredRow.label.contains("每 5 分钟"), "the row does not say how often it is checked: \(alfredRow.label)")
        let botWatcherId = String(botRow.identifier.dropFirst("watcher.row.".count))

        // Alfred's watcher: open it, pause it, resume it.
        alfredRow.tap()
        XCTAssertTrue(element("watcher.detail", in: app).waitForExistence(timeout: patience), "the detail did not open\n\(app.debugDescription)")
        let status = element("watcher.detail.status", in: app)
        XCTAssertTrue(status.waitForExistence(timeout: patience), "no status\n\(app.debugDescription)")
        XCTAssertEqual(status.label, "已启用")
        element("watcher.pause", in: app).tap()
        XCTAssertTrue(wait(timeout: patience) { element("watcher.detail.status", in: app).label == "已暂停" }, "the watcher did not show as 已暂停\n\(app.debugDescription)")
        XCTAssertTrue(element("watcher.resume", in: app).exists, "a paused watcher offers 恢复")
        element("watcher.resume", in: app).tap()
        XCTAssertTrue(wait(timeout: patience) { element("watcher.detail.status", in: app).label == "已启用" }, "the watcher did not show as running again\n\(app.debugDescription)")
        XCTAssertTrue(element("watcher.pause", in: app).waitForExistence(timeout: patience), "no 暂停 after resuming\n\(app.debugDescription)")
        goBack(in: app)

        // 助手's page lists its watcher, and only its own.
        openTab("对话", in: app)
        showTheList(app)
        element("chats.row.helper", in: app).tap()
        let title = element("chat.header.title", in: app)
        XCTAssertTrue(title.waitForExistence(timeout: patience), "no bot header\n\(app.debugDescription)")
        title.tap()
        XCTAssertTrue(element("bot.page", in: app).waitForExistence(timeout: patience), "the bot's page did not open\n\(app.debugDescription)")
        XCTAssertTrue(element("bot.page.watchers", in: app).waitForExistence(timeout: patience), "no 监视器 on the bot's page\n\(app.debugDescription)")
        let pageRow = element("watcher.row.\(botWatcherId)", in: app)
        XCTAssertTrue(pageRow.waitForExistence(timeout: patience), "the bot's page does not list its watcher\n\(app.debugDescription)")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'watcher.row.' AND label CONTAINS '示例价格'")).firstMatch.exists, "Alfred's watcher is on the bot's page")

        // Delete it through the confirmation: the view pops back to the page, which has no section any more.
        pageRow.tap()
        XCTAssertTrue(element("watcher.detail", in: app).waitForExistence(timeout: patience), "the detail did not open\n\(app.debugDescription)")
        element("watcher.delete", in: app).tap()
        let confirm = app.sheets.buttons["删除"]
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        confirm.tap()
        XCTAssertTrue(element("watcher.detail", in: app).waitForNonExistence(timeout: patience), "the detail did not close\n\(app.debugDescription)")
        XCTAssertTrue(element("bot.page", in: app).waitForExistence(timeout: patience), "the bot's page did not come back\n\(app.debugDescription)")
        XCTAssertTrue(element("bot.page.watchers", in: app).waitForNonExistence(timeout: patience), "the bot's page still has the section")
        XCTAssertFalse(element("watcher.row.\(botWatcherId)", in: app).exists, "the deleted watcher is still on the bot's page")

        // The 任务 tab keeps Alfred's watcher only.
        openTab("任务", in: app)
        XCTAssertTrue(element("watchers.section", in: app).waitForExistence(timeout: patience), "Alfred's watcher is gone with the bot's\n\(app.debugDescription)")
        _ = try watcherRow(titled: "示例价格", in: app)
        XCTAssertTrue(element("watcher.row.\(botWatcherId)", in: app).waitForNonExistence(timeout: patience), "the deleted watcher is still in the 任务 tab")
    }

    // MARK: Helpers

    /// The row of the watcher with this title.
    @MainActor
    private func watcherRow(titled title: String, in app: XCUIApplication) throws -> XCUIElement {
        let row = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'watcher.row.' AND label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: patience), "the 任务 tab does not list \(title)\n\(app.debugDescription)")
        return row
    }

    @MainActor
    private func goBack(in app: XCUIApplication) {
        let back = app.navigationBars.buttons.element(boundBy: 0)
        XCTAssertTrue(back.waitForExistence(timeout: patience), "no back button\n\(app.debugDescription)")
        back.tap()
    }

    @MainActor
    private func openTab(_ name: String, in app: XCUIApplication) {
        app.tabBars.buttons[name].tap()
    }

    @MainActor
    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    /// Polls `condition` until it holds or `timeout` passes.
    @MainActor
    private func wait(timeout: TimeInterval, until condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            usleep(250_000)
        }
        return condition()
    }

    // MARK: Pairing

    @MainActor
    private func launchPaired() throws -> XCUIApplication {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-bot --seed-watcher --watcher-fixture <file> and pass its pairing to run this test")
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
