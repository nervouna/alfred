import XCTest

/// The Alfred app, set to English first with the `en_CN` locale whatever the simulator's own language is, so that
/// the parts of a combined accessibility label are joined with the same separator on every simulator. Every test
/// builds Alfred with this and launches it; a test that needs other arguments appends them before `launch()`.
func alfredApp() -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments += ["-AppleLanguages", "(en-CN,zh-Hans-CN)", "-AppleLocale", "en_CN"]
    return app
}

@MainActor
private func alfredElement(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
}

/// Whether the keyboard is on the screen. On the iPhone 18 Pro a keyboard dragged away stays in the accessibility
/// tree, parked below the screen with the composer still focused, so `app.keyboards` is not empty; it is up only
/// while its frame overlaps the window.
@MainActor
func keyboardIsUp(in app: XCUIApplication) -> Bool {
    let keyboard = app.keyboards.firstMatch
    return keyboard.exists && keyboard.frame.intersects(app.windows.firstMatch.frame)
}

/// Pairs the launched app with the stack (`pairing` is the JSON `app-dev` prints) and, unless `opening` is false, opens
/// Alfred's chat from the list, which is the 对话 tab's root with or without bots. It returns once the chat's composer is
/// there, or once the list shows Alfred's row when the test works from the list. An app that is paired already is
/// unpaired first.
@MainActor
func pairAlfred(_ app: XCUIApplication, pairing: String, opening: Bool = true, patience: TimeInterval = 30) {
    unpairIfPaired(app, patience: patience)

    // The pairing goes in through the pasteboard, by the paste button that needs no paste prompt.
    UIPasteboard.general.string = pairing
    let paste = app.buttons["粘贴配对信息"]
    XCTAssertTrue(paste.waitForExistence(timeout: patience), "the pairing screen has no paste button\n\(app.debugDescription)")
    paste.tap()

    XCTAssertTrue(app.tabBars.buttons["对话"].waitForExistence(timeout: patience), "the chat tab did not appear\n\(app.debugDescription)")
    let row = alfredElement("chats.row.alfred", in: app)
    XCTAssertTrue(row.waitForExistence(timeout: patience), "no list of chats\n\(app.debugDescription)")
    guard opening else { return }
    row.tap()
    XCTAssertTrue(alfredElement("composer", in: app).waitForExistence(timeout: patience), "Alfred's chat did not open\n\(app.debugDescription)")
}

/// Leaves the app on the pairing screen: a paired app unpairs through the menu of Alfred's chat, opened from the list,
/// and one whose device the server no longer knows (the stack was restarted) pairs again from the failure screen.
@MainActor
func unpairIfPaired(_ app: XCUIApplication, patience: TimeInterval = 30) {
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
        // The app shows the revoked screen only after its first request to the stack fails, which can be after the
        // tab has appeared. Wait for whichever comes first: the list's row (unpair through the menu) or 重新配对.
        let row = alfredElement("chats.row.alfred", in: app)
        let rowOrRepair = Date().addingTimeInterval(patience)
        while Date() < rowOrRepair, !row.exists, !repair.exists {
            usleep(100_000)
        }
        if repair.exists {
            repair.tap()
        } else {
            XCTAssertTrue(row.exists, "no list of chats\n\(app.debugDescription)")
            row.tap()
            let more = app.buttons["更多"]
            XCTAssertTrue(more.waitForExistence(timeout: patience), "no menu button\n\(app.debugDescription)")
            more.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            let item = app.buttons["取消配对"]
            XCTAssertTrue(item.waitForExistence(timeout: patience), "no 取消配对 in the menu\n\(app.debugDescription)")
            item.tap()
            // The confirmation is a sheet with a button of the same name. Wait for that one: a tap on the first
            // button of that name can land on the menu item while it is still fading out.
            let confirm = app.sheets.buttons["取消配对"]
            XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation sheet\n\(app.debugDescription)")
            confirm.tap()
        }
    }
    XCTAssertTrue(paste.waitForExistence(timeout: patience), "the app did not return to pairing\n\(app.debugDescription)")
}
