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

/// Taps 重新配对 until the pairing screen shows: after each tap it waits up to 5 s for 粘贴配对信息 and taps again while
/// 重新配对 is still on screen, at most 3 taps in all. `taps` counts the taps made, for the failure message.
@MainActor
private func tapRepair(_ repair: XCUIElement, paste: XCUIElement, taps: inout Int) {
    while taps < 3 {
        repair.tap()
        taps += 1
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline, !paste.exists, repair.exists {
            usleep(100_000)
        }
        if paste.exists || !repair.exists { return }
    }
}

/// Waits for one step of unpairing: `element`, or 重新配对, whichever shows first. The app turns to 重新配对 at any
/// point (its first request to the stack can fail after the list has appeared), so every step checks for it. It
/// returns true when the element is there; when 重新配对 shows first it taps it (`tapRepair`) and returns false; when
/// neither shows it records a failure naming the step and returns false.
@MainActor
private func unpairStep(_ name: String, _ element: XCUIElement, repair: XCUIElement, paste: XCUIElement, taps: inout Int,
                        in app: XCUIApplication, patience: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(patience)
    while Date() < deadline {
        if element.exists { return true }
        if repair.exists {
            XCTContext.runActivity(named: "unpair: 重新配对 shown at \(name)") { _ in
                tapRepair(repair, paste: paste, taps: &taps)
            }
            return false
        }
        usleep(100_000)
    }
    XCTFail("no \(name) and no 重新配对\n\(app.debugDescription)")
    return false
}

/// Leaves the app on the pairing screen: a paired app unpairs through the menu of Alfred's chat, opened from the list,
/// and one whose device the server no longer knows (the stack was restarted) pairs again from the failure screen.
/// Every step of the menu path also accepts 重新配对, which tapping finishes on the pairing screen.
@MainActor
func unpairIfPaired(_ app: XCUIApplication, patience: TimeInterval = 30) {
    let paste = app.buttons["粘贴配对信息"]
    let tab = app.tabBars.buttons["对话"]
    let repair = app.buttons["重新配对"]
    let deadline = Date().addingTimeInterval(patience)
    while Date() < deadline, !paste.exists, !tab.exists, !repair.exists {
        usleep(100_000)
    }
    var taps = 0
    if repair.exists {
        XCTContext.runActivity(named: "unpair: 重新配对 shown on the first look") { _ in
            tapRepair(repair, paste: paste, taps: &taps)
        }
    } else if tab.exists {
        let row = alfredElement("chats.row.alfred", in: app)
        guard unpairStep("the list's row (chats.row.alfred)", row, repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else {
            return finishUnpairing(paste, taps: taps, in: app, patience: patience)
        }
        XCTContext.runActivity(named: "unpair: menu path") { _ in
            row.tap()
            let more = app.buttons["更多"]
            guard unpairStep("the menu button (更多)", more, repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else { return }
            more.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            let item = app.buttons["取消配对"]
            guard unpairStep("the unpair item (取消配对) in the menu", item, repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else { return }
            item.tap()
            // The confirmation is a sheet with a button of the same name. Wait for that one: a tap on the first
            // button of that name can land on the menu item while it is still fading out.
            let confirm = app.sheets.buttons["取消配对"]
            guard unpairStep("the unpair confirmation (取消配对 sheet)", confirm, repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else { return }
            confirm.tap()
        }
    }
    finishUnpairing(paste, taps: taps, in: app, patience: patience)
}

@MainActor
private func finishUnpairing(_ paste: XCUIElement, taps: Int, in app: XCUIApplication, patience: TimeInterval) {
    XCTAssertTrue(paste.waitForExistence(timeout: patience), "the app did not return to pairing (重新配对 taps: \(taps))\n\(app.debugDescription)")
}
