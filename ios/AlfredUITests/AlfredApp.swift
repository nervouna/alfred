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

@MainActor
private func waitForInput(timeout: TimeInterval, until condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if condition() { return true }
        usleep(250_000)
    }
    return condition()
}

@MainActor
func focusBudgetField(_ field: XCUIElement, showing initial: String, done: XCUIElement, in app: XCUIApplication,
                      timeout: TimeInterval, tapX: CGFloat, context: (CGRect) -> [CGRect]?) {
    let window = app.windows.firstMatch.frame
    func idleFrames() -> [CGRect]? {
        guard let snapshot = try? field.snapshot(), snapshot.isEnabled, snapshot.value as? String == initial,
              !snapshot.frame.isEmpty, window.contains(snapshot.frame), field.isHittable,
              let frames = context(snapshot.frame), !keyboardIsUp(in: app), !done.exists else { return nil }
        return frames + [snapshot.frame]
    }

    var previous: [CGRect]?
    var steady = 0
    XCTAssertTrue(waitForInput(timeout: timeout) {
        let frames = idleFrames()
        steady = frames != nil && frames == previous ? steady + 1 : 0
        previous = frames
        return steady >= 3
    }, "the budget field did not settle in the expected screen")
    field.coordinate(withNormalizedOffset: CGVector(dx: tapX, dy: 0.5)).tap()
    let changed = waitForInput(timeout: 5) { idleFrames() != previous }
    if !changed, idleFrames() == previous {
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.5)).tap()
    }
}

@MainActor
func waitForEditingKeyboard(at field: XCUIElement, in app: XCUIApplication, timeout: TimeInterval) {
    let keyboard = app.keyboards.firstMatch
    let window = app.windows.firstMatch.frame
    var previous: [CGRect] = []
    let settled = waitForInput(timeout: timeout) {
        guard let keys = (try? keyboard.snapshot())?.frame, keys.intersects(window),
              let input = (try? field.snapshot())?.frame, !input.isEmpty, input.maxY <= keys.minY else {
            previous = []
            return false
        }
        let frames = [keys, input]
        defer { previous = frames }
        return frames == previous
    }
    XCTAssertTrue(settled, "the keyboard did not settle below \(field.identifier)")
}

@MainActor
@discardableResult
func allowAlfredNotifications(waiting seconds: TimeInterval = 0) -> Bool {
    let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
    guard alert.exists || (seconds > 0 && alert.waitForExistence(timeout: seconds)) else { return false }
    let title = NSPredicate(format: "label CONTAINS 'Alfred' AND (label CONTAINS[c] 'notification' OR label CONTAINS '通知')")
    guard title.evaluate(with: alert) || alert.staticTexts.matching(title).firstMatch.exists else { return false }
    let allow = alert.buttons.matching(NSPredicate(format: "label IN {'Allow', '允许'}")).firstMatch
    guard allow.waitForExistence(timeout: 10), allow.wait(for: \.isHittable, toEqual: true, timeout: 10) else {
        XCTFail("Alfred's notification prompt has no tappable Allow button")
        return false
    }
    allow.tap()
    XCTAssertTrue(alert.waitForNonExistence(timeout: 30), "the notification prompt stayed")
    return true
}

@MainActor
private func waitWhilePairing(_ target: XCUIElement, timeout: TimeInterval, tappable: Bool = false) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
        let ready = target.waitForExistence(timeout: 1) && (!tappable || target.isHittable)
        if allowAlfredNotifications() { continue }
        if ready { return true }
    } while Date() < deadline
    return false
}

@MainActor
func pastePairing(_ pairing: String, in app: XCUIApplication, patience: TimeInterval) {
    UIPasteboard.general.string = pairing
    let paste = app.buttons["粘贴配对信息"]
    XCTAssertTrue(paste.waitForExistence(timeout: patience), "the pairing screen has no paste button")
    XCTAssertTrue(paste.wait(for: \.isEnabled, toEqual: true, timeout: patience), "the pairing paste button stayed disabled")
    paste.tap()
}

/// Pairs the launched app with the stack (`pairing` is the JSON `app-dev` prints) and, unless `opening` is false, opens
/// Alfred's chat from the list, which is the 对话 tab's root with or without bots. It returns once the chat's composer is
/// there, or once the list shows Alfred's row when the test works from the list. An app that is paired already is
/// unpaired first.
@MainActor
func pairAlfred(_ app: XCUIApplication, pairing: String, opening: Bool = true, patience: TimeInterval = 30) {
    unpairIfPaired(app, patience: patience)
    pastePairing(pairing, in: app, patience: patience)

    XCTAssertTrue(waitWhilePairing(app.tabBars.buttons["对话"], timeout: patience), "the chat tab did not appear\n\(app.debugDescription)")
    let row = alfredElement("chats.row.alfred", in: app)
    allowAlfredNotifications(waiting: 2)
    XCTAssertTrue(waitWhilePairing(row, timeout: patience, tappable: true), "no tappable Alfred row in the list of chats\n\(app.debugDescription)")
    guard opening else { return }
    row.tap()
    XCTAssertTrue(waitWhilePairing(alfredElement("composer", in: app), timeout: patience), "Alfred's chat did not open\n\(app.debugDescription)")
}

/// Taps `element` by the centre of its frame, once the frame holds still, and returns whether it did. The frame comes
/// from two snapshots 0.15 s apart that agree: one taken as the element first exists can be mid-push, mid-scale or
/// mid-slide. `XCUIElement.tap()` resolves the element again when it runs and fails the test when the element is gone,
/// and the app can replace the list with the revoked screen at any moment, so a check that the element exists and a
/// `tap()` after it leave a window for that. A snapshot that cannot be taken only throws, and a tap at a coordinate of
/// the app does not resolve anything: when the screen has changed meanwhile, the tap lands on the new screen and the
/// next look finds out. False means the element is not there or still moving: look again.
@MainActor
private func tapIfThere(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
    guard let first = (try? element.snapshot())?.frame else { return false }
    usleep(150_000)
    guard let second = (try? element.snapshot())?.frame, second == first else { return false }
    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: second.midX, dy: second.midY)).tap()
    return true
}

/// Taps 重新配对 until the pairing screen shows: after each tap it waits up to 5 s for 粘贴配对信息 and taps again while
/// 重新配对 is still on screen, at most 3 taps in all. `taps` counts the taps made, for the failure message.
@MainActor
private func tapRepair(_ repair: XCUIElement, paste: XCUIElement, taps: inout Int, in app: XCUIApplication) {
    while taps < 3 {
        // A button still moving is looked at again for up to 5 s; one that is gone ends it.
        let ready = Date().addingTimeInterval(5)
        var tapped = false
        while !tapped, Date() < ready, repair.exists {
            tapped = tapIfThere(repair, in: app)
        }
        guard tapped else { return }
        taps += 1
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline, !paste.exists, repair.exists {
            usleep(100_000)
        }
        if paste.exists || !repair.exists { return }
    }
}

/// One step of unpairing: waits for `element`, or 重新配对, whichever shows first, and taps it. The app turns to 重新配对
/// at any point (its first request to the stack can fail after the list has appeared, and nothing on the list shows
/// that the exchange is over), so every step checks for it, and every tap is made with `tapIfThere`, which cannot fail
/// when the screen has changed since the look. It returns true when it tapped the element; when 重新配对 shows first it
/// taps that (`tapRepair`) and returns false; when neither shows it records a failure naming the step and returns false.
@MainActor
private func unpairStep(_ name: String, _ element: XCUIElement, repair: XCUIElement, paste: XCUIElement, taps: inout Int,
                        in app: XCUIApplication, patience: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(patience)
    while Date() < deadline {
        allowAlfredNotifications()
        if tapIfThere(element, in: app) { return true }
        if repair.exists {
            XCTContext.runActivity(named: "unpair: 重新配对 shown at \(name)") { _ in
                tapRepair(repair, paste: paste, taps: &taps, in: app)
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
        allowAlfredNotifications()
        usleep(100_000)
    }
    allowAlfredNotifications()
    var taps = 0
    if repair.exists {
        XCTContext.runActivity(named: "unpair: 重新配对 shown on the first look") { _ in
            tapRepair(repair, paste: paste, taps: &taps, in: app)
        }
    } else if tab.exists {
        XCTContext.runActivity(named: "unpair: menu path") { _ in
            let row = alfredElement("chats.row.alfred", in: app)
            guard unpairStep("the list's row (chats.row.alfred)", row, repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else { return }
            guard unpairStep("the menu button (更多)", app.buttons["更多"], repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else { return }
            guard unpairStep("the unpair item (取消配对) in the menu", app.buttons["取消配对"], repair: repair, paste: paste, taps: &taps, in: app, patience: patience) else { return }
            // The confirmation is a sheet with a button of the same name. Wait for that one: a tap on the first
            // button of that name can land on the menu item while it is still fading out.
            _ = unpairStep("the unpair confirmation (取消配对 sheet)", app.sheets.buttons["取消配对"], repair: repair, paste: paste, taps: &taps, in: app, patience: patience)
        }
    }
    finishUnpairing(paste, taps: taps, in: app, patience: patience)
}

@MainActor
private func finishUnpairing(_ paste: XCUIElement, taps: Int, in app: XCUIApplication, patience: TimeInterval) {
    XCTAssertTrue(paste.waitForExistence(timeout: patience), "the app did not return to pairing (重新配对 taps: \(taps))\n\(app.debugDescription)")
}
