import XCTest

/// Pairs the app with a running `node scripts/app-dev.ts` and works Alfred's profile page, which the avatar in the chat's
/// header opens: the avatar large over his name, the 规则 and 记忆 segments directly under them (pinned below the navigation
/// bar once the content has scrolled up to them), and ALFRED.md shown as Markdown and edited in place. The 记忆 part has its own tests (`MemoryUITests`). The pairing comes from the environment variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to
/// xcodebuild); without it the tests skip themselves. Nothing here runs the model.
///
/// A new stack's workspace holds Alfred's default ALFRED.md, which starts with `# Workspace rules`. The tests that change
/// the file write their own text through the editor (`ensureBaseline`) and leave the stack's ALFRED.md changed, so the
/// first test accepts the heading of the default text and of theirs.
///
/// The conflict test changes the file behind the app's back with the device token from the pairing, over the same
/// workbench API the app uses.
///
/// When `ALFRED_SHOTS` names a directory (pass `TEST_RUNNER_ALFRED_SHOTS`), the tests save screenshots of the page, the
/// editor and the conflict alert there, in the appearance the device has.
final class ProfileUITests: XCTestCase {
    private let patience: TimeInterval = 30

    /// The heading of the default ALFRED.md of a new stack.
    private let defaultHeading = "Workspace rules"
    /// The text the tests start from, and the heading it shows.
    private let baselineHeading = "Alfred 工作规则"
    private let baselineItem = "报告开头先写三行摘要。"
    private var baseline: String { "# \(baselineHeading)\n\n- \(baselineItem)\n" }

    // MARK: The page

    @MainActor
    func test1TheAvatarOpensTheProfileWithItsHeroAndTheRules() throws {
        let app = try launchPaired()
        let chatAvatar = element("chat.header.avatar", in: app)
        XCTAssertTrue(chatAvatar.waitForExistence(timeout: patience), "no avatar in the chat\n\(app.debugDescription)")
        XCTAssertEqual(chatAvatar.frame.width, 72, accuracy: 1, "the avatar changed size")
        XCTAssertEqual(chatAvatar.elementType, .button, "the avatar is not a button\n\(app.debugDescription)")
        chatAvatar.tap()

        XCTAssertTrue(element("profile.page", in: app).waitForExistence(timeout: patience), "the avatar did not open the profile\n\(app.debugDescription)")

        // The hero, the avatar 128 pt and centred over the name, comes first under the navigation bar, and the segmented
        // control sits directly under it. 规则 is the segment that shows first.
        let avatar = element("profile.avatar", in: app)
        let name = element("profile.name", in: app)
        let parts = element("profile.parts", in: app)
        XCTAssertTrue(avatar.waitForExistence(timeout: patience), "no avatar on the profile\n\(app.debugDescription)")
        XCTAssertEqual(avatar.frame.width, 128, accuracy: 1)
        XCTAssertEqual(avatar.frame.height, 128, accuracy: 1)
        XCTAssertEqual(avatar.frame.midX, app.frame.midX, accuracy: 2)
        XCTAssertTrue(name.exists, "no name\n\(app.debugDescription)")
        XCTAssertEqual(name.label, "Alfred")
        XCTAssertEqual(name.frame.midX, app.frame.midX, accuracy: 2)
        XCTAssertGreaterThanOrEqual(name.frame.minY, avatar.frame.maxY - 1, "the name is not under the avatar")
        XCTAssertTrue(parts.exists, "no segmented control\n\(app.debugDescription)")
        assertControlUnderHero(in: app)
        XCTAssertTrue(app.buttons["规则"].exists && app.buttons["记忆"].exists, "the segments are not 规则 and 记忆\n\(app.debugDescription)")
        XCTAssertTrue(app.buttons["规则"].isSelected, "规则 is not the first segment")
        XCTAssertFalse(app.buttons["记忆"].isSelected)

        // The bar has the standard back button, which says where it goes, and 编辑 on the trailing side.
        let back = backButton(in: app)
        XCTAssertTrue(back.exists, "no back button\n\(app.debugDescription)")
        let edit = element("profile.edit", in: app)
        XCTAssertTrue(edit.exists, "no 编辑 button\n\(app.debugDescription)")
        XCTAssertGreaterThan(edit.frame.midX, app.frame.midX, "编辑 is not on the trailing side")

        // The rules: the seeded ALFRED.md's heading shows as a heading, not as Markdown source. A stack that an earlier run
        // of these tests changed shows the heading of their text instead (the one of `ensureBaseline`, or `规则 <stamp>`).
        let rulesText = element("profile.rules.text", in: app)
        XCTAssertTrue(rulesText.waitForExistence(timeout: patience), "the rules do not show\n\(app.debugDescription)")
        let heading = try XCTUnwrap(topmostText(in: rulesText), "the rules show no text\n\(app.debugDescription)").label
        let known = heading == defaultHeading || heading == baselineHeading || heading.hasPrefix("规则 ")
        XCTAssertTrue(known, "the first line of the rules is \(heading), not the seeded heading\n\(app.debugDescription)")
        XCTAssertFalse(app.staticTexts["# \(heading)"].exists, "the Markdown source shows instead of the rendering")
        snapshot("profile")

        // 记忆 shows its list, with ＋ and no 编辑, with the hero as its first row and the control in the same place.
        let partsFrame = parts.frame
        app.buttons["记忆"].tap()
        XCTAssertTrue(element("memory.add", in: app).waitForExistence(timeout: patience), "记忆 shows no list\n\(app.debugDescription)")
        XCTAssertTrue(app.buttons["记忆"].isSelected, "记忆 is not selected")
        XCTAssertFalse(rulesText.exists, "记忆 still shows the rules")
        XCTAssertFalse(edit.exists, "记忆 has an 编辑 button")
        XCTAssertTrue(element("profile.avatar", in: app).exists && element("profile.name", in: app).exists, "记忆 has no hero")
        assertControlUnderHero(in: app)
        XCTAssertTrue(samePlace(parts.frame, partsFrame), "the segmented control moved between the parts (\(partsFrame) to \(parts.frame))")
        app.buttons["规则"].tap()
        XCTAssertTrue(app.staticTexts[heading].waitForExistence(timeout: patience), "规则 does not show the rules again\n\(app.debugDescription)")

        // The back button returns to the chat, where the avatar is still 72 pt and centred.
        back.tap()
        XCTAssertTrue(element("profile.page", in: app).waitForNonExistence(timeout: patience), "the profile stayed\n\(app.debugDescription)")
        XCTAssertTrue(chatAvatar.waitForExistence(timeout: patience), "no avatar after coming back\n\(app.debugDescription)")
        XCTAssertEqual(chatAvatar.frame.width, 72, accuracy: 1)
        XCTAssertEqual(chatAvatar.frame.midX, app.frame.midX, accuracy: 2)
    }

    // MARK: Editing

    @MainActor
    func test2EditingChangesTheTextAndASavedTextShowsAfterLeavingAndReturning() throws {
        let app = try launchPaired()
        openProfile(in: app)
        ensureBaseline(in: app)

        // The editor: 取消 and 保存 in the bar and no back button, the segmented control off and pinned under the bar
        // with the hero gone, the editor under it, a count under the text.
        let stamp = String(Int(Date().timeIntervalSince1970))
        let heading = "规则 \(stamp)"
        let item = "回复之前先看一眼 ALFRED.md"
        let text = "# \(heading)\n\n- \(item)\n"
        tapWhenSettled(element("profile.edit", in: app), in: app)
        let editor = element("profile.rules.editor", in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: patience), "the editor did not open\n\(app.debugDescription)")
        XCTAssertEqual(editor.value as? String, baseline, "the editor does not hold the rules")
        XCTAssertTrue(element("profile.cancel", in: app).exists, "no 取消\n\(app.debugDescription)")
        XCTAssertTrue(element("profile.save", in: app).exists, "no 保存\n\(app.debugDescription)")
        XCTAssertFalse(element("profile.edit", in: app).exists, "编辑 stayed while editing")
        XCTAssertFalse(backButton(in: app).exists, "the back button stayed while editing\n\(app.debugDescription)")
        XCTAssertFalse(element("profile.parts", in: app).isEnabled, "the segmented control is on while editing")
        XCTAssertFalse(element("profile.avatar", in: app).exists, "the hero stayed while editing\n\(app.debugDescription)")
        assertControlPinned(in: app)
        XCTAssertFalse(element("profile.save", in: app).isEnabled, "保存 is on while the text is unchanged")
        XCTAssertEqual(element("profile.rules.count", in: app).label, "\(baseline.utf8.count) / 8192")

        // Changing the text turns 保存 on and moves the count by the UTF-8 bytes typed.
        replaceText(in: editor, with: text, app: app)
        XCTAssertTrue(wait(timeout: patience) { editor.value as? String == text }, "the editor holds \(String(describing: editor.value))")
        XCTAssertTrue(wait(timeout: patience) { element("profile.save", in: app).isEnabled }, "保存 stayed off after a change\n\(app.debugDescription)")
        XCTAssertEqual(element("profile.rules.count", in: app).label, "\(text.utf8.count) / 8192")
        snapshot("profile-editor")

        // Saving shows the new text, rendered, and leaves the editor.
        element("profile.save", in: app).tap()
        XCTAssertTrue(app.staticTexts[heading].waitForExistence(timeout: patience), "the saved heading does not show\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts[item].exists, "the saved item does not show")
        XCTAssertFalse(app.staticTexts[baselineHeading].exists, "the old heading is still shown")
        XCTAssertTrue(editor.waitForNonExistence(timeout: patience), "the editor stayed after the save")
        XCTAssertTrue(backButton(in: app).waitForExistence(timeout: patience), "no back button after the save\n\(app.debugDescription)")
        XCTAssertTrue(element("profile.parts", in: app).isEnabled, "the segmented control stayed off")

        // Leave and come back: the new text is there.
        backButton(in: app).tap()
        XCTAssertTrue(element("profile.page", in: app).waitForNonExistence(timeout: patience), "the profile stayed\n\(app.debugDescription)")
        openProfile(in: app)
        XCTAssertTrue(app.staticTexts[heading].waitForExistence(timeout: patience), "the new text is gone after leaving and returning\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts[item].exists)

        // A new launch reads it from Alfred, which is where the save went.
        let again = try launchPaired()
        openProfile(in: again)
        XCTAssertTrue(again.staticTexts[heading].waitForExistence(timeout: patience), "Alfred does not hold the saved text\n\(again.debugDescription)")
        XCTAssertTrue(again.staticTexts[item].exists)
    }

    @MainActor
    func test3CancellingAChangedTextAsksFirst() throws {
        let app = try launchPaired()
        openProfile(in: app)
        ensureBaseline(in: app)

        // An unchanged text is left at once.
        tapWhenSettled(element("profile.edit", in: app), in: app)
        let editor = element("profile.rules.editor", in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: patience), "the editor did not open\n\(app.debugDescription)")
        tapWhenSettled(element("profile.cancel", in: app), in: app)
        XCTAssertTrue(editor.waitForNonExistence(timeout: patience), "取消 asked about a text that was not changed\n\(app.debugDescription)")
        XCTAssertEqual(app.sheets.count, 0, "取消 asked about a text that was not changed")
        XCTAssertTrue(app.staticTexts[baselineHeading].exists, "the rules do not show after 取消")

        // A changed text asks first. Keeping it leaves the editor as it was, with the text.
        tapWhenSettled(element("profile.edit", in: app), in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: patience), "the editor did not open\n\(app.debugDescription)")
        let changed = baseline + "- 这一行不会被保存\n"
        replaceText(in: editor, with: changed, app: app)
        XCTAssertTrue(wait(timeout: patience) { editor.value as? String == changed }, "the editor holds \(String(describing: editor.value))")
        tapWhenSettled(element("profile.cancel", in: app), in: app)
        let discard = app.sheets.buttons["放弃修改"]
        XCTAssertTrue(discard.waitForExistence(timeout: patience), "取消 did not ask before dropping the changes\n\(app.debugDescription)")
        // The dialog opens from the 取消 button as a popover, which has no cancel button of its own: a tap outside it keeps
        // the edit.
        element("PopoverDismissRegion", in: app).tap()
        XCTAssertTrue(discard.waitForNonExistence(timeout: patience), "the dialog stayed\n\(app.debugDescription)")
        XCTAssertEqual(editor.value as? String, changed, "keeping the edit lost the text")
        XCTAssertTrue(element("profile.save", in: app).isEnabled, "保存 went off after keeping the edit")

        // Discarding goes back to the rules as they were saved.
        tapWhenSettled(element("profile.cancel", in: app), in: app)
        XCTAssertTrue(discard.waitForExistence(timeout: patience), "the second 取消 did not ask\n\(app.debugDescription)")
        discard.tap()
        XCTAssertTrue(editor.waitForNonExistence(timeout: patience), "the editor stayed after 放弃修改\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts[baselineHeading].waitForExistence(timeout: patience), "the saved rules do not show\n\(app.debugDescription)")
        XCTAssertFalse(app.staticTexts["这一行不会被保存"].exists, "the discarded line shows")
    }

    @MainActor
    func test4AConflictOffersTheNewContentOrTheDraft() throws {
        let app = try launchPaired()
        openProfile(in: app)
        ensureBaseline(in: app)

        tapWhenSettled(element("profile.edit", in: app), in: app)
        let editor = element("profile.rules.editor", in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: patience), "the editor did not open\n\(app.debugDescription)")
        let mine = baseline + "- 我写的一行\n"
        replaceText(in: editor, with: mine, app: app)
        XCTAssertTrue(wait(timeout: patience) { editor.value as? String == mine }, "the editor holds \(String(describing: editor.value))")

        // The file changes behind the app's back, so the edit is against an old version.
        let theirItem = "另一处写的一行 \(Int(Date().timeIntervalSince1970))"
        let theirs = "# \(baselineHeading)\n\n- \(theirItem)\n"
        try saveRulesBehindTheApp(theirs)

        // 取消 in the alert stays in the editor with the draft, and saving again conflicts again.
        tapWhenSettled(element("profile.save", in: app), in: app)
        let alert = app.alerts["ALFRED.md 已被改动"]
        XCTAssertTrue(alert.waitForExistence(timeout: patience), "no conflict alert\n\(app.debugDescription)")
        XCTAssertTrue(alert.buttons["载入新内容"].exists && alert.buttons["取消"].exists, "the alert does not offer 载入新内容 and 取消\n\(alert.debugDescription)")
        snapshot("profile-conflict")
        alert.buttons["取消"].tap()
        XCTAssertTrue(alert.waitForNonExistence(timeout: patience), "the alert stayed")
        XCTAssertTrue(editor.exists, "取消 left the editor")
        XCTAssertEqual(editor.value as? String, mine, "取消 lost the draft")
        tapWhenSettled(element("profile.save", in: app), in: app)
        XCTAssertTrue(alert.waitForExistence(timeout: patience), "a second save did not conflict again\n\(app.debugDescription)")

        // 载入新内容 replaces the draft with what the file holds now, and nothing has been saved over it.
        alert.buttons["载入新内容"].tap()
        XCTAssertTrue(wait(timeout: patience) { editor.value as? String == theirs }, "the editor holds \(String(describing: editor.value)), not the new content")
        XCTAssertTrue(wait(timeout: patience) { !element("profile.save", in: app).isEnabled }, "保存 is on over the reloaded text")
        XCTAssertEqual(app.alerts.count, 0)

        // Cancelling the unchanged, reloaded text shows the other side's line.
        tapWhenSettled(element("profile.cancel", in: app), in: app)
        XCTAssertTrue(app.staticTexts[theirItem].waitForExistence(timeout: patience), "the rules do not show the reloaded text\n\(app.debugDescription)")
        XCTAssertFalse(app.staticTexts["我写的一行"].exists)
    }

    // MARK: Scrolling

    @MainActor
    func test5TheControlSitsUnderTheHeroAndPinsWhenTheTextScrollsUpToIt() throws {
        let app = try launchPaired()
        openProfile(in: app)
        ensureBaseline(in: app)

        // A text longer than the screen, so that there is something to scroll.
        let items = (1...30).map { "- 第\($0)条规则" }.joined(separator: "\n")
        let long = "# \(baselineHeading)\n\n\(items)\n"
        tapWhenSettled(element("profile.edit", in: app), in: app)
        let editor = element("profile.rules.editor", in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: patience), "the editor did not open\n\(app.debugDescription)")
        replaceText(in: editor, with: long, app: app)
        XCTAssertTrue(wait(timeout: patience) { editor.value as? String == long }, "the editor holds \(String(describing: editor.value))")
        tapWhenSettled(element("profile.save", in: app), in: app)
        XCTAssertTrue(editor.waitForNonExistence(timeout: patience), "the editor stayed after the save")
        XCTAssertTrue(app.staticTexts["第30条规则"].waitForExistence(timeout: patience), "the long text does not show\n\(app.debugDescription)")

        // At rest the hero comes first and the control sits directly under it.
        let avatar = element("profile.avatar", in: app)
        let parts = element("profile.parts", in: app)
        assertControlUnderHero(in: app)
        let rest = parts.frame
        let avatarTop = avatar.frame.minY

        // A short scroll moves the hero and the control up together: the control has not reached the bar yet.
        drag(upBy: 90, in: app)
        XCTAssertTrue(wait(timeout: patience) { avatar.exists && avatar.frame.minY < avatarTop - 40 }, "the hero did not scroll with the text (at \(avatar.frame))")
        settle(avatar)
        let scrolledBy = avatarTop - avatar.frame.minY
        XCTAssertEqual(rest.minY - parts.frame.minY, scrolledBy, accuracy: 3, "the segmented control did not move with the text (\(rest) to \(parts.frame), the hero by \(scrolledBy))")
        XCTAssertGreaterThan(parts.frame.minY, app.navigationBars.firstMatch.frame.maxY + pinnedGap + 16, "the segmented control pinned before the text reached it (\(parts.frame))")
        snapshot("profile-scrolling")

        // Just short of the bar the control is still moving with the text.
        let barBottom = app.navigationBars.firstMatch.frame.maxY
        drag(parts, to: barBottom + 24, in: app)
        XCTAssertEqual(parts.frame.minY, barBottom + 24, accuracy: 6, "the segmented control did not keep moving with the text up to the bar (\(parts.frame), bar \(barBottom))")

        // Scrolled up to it, the control stays at the bottom edge of the bar with the text going under it.
        app.swipeUp()
        app.swipeUp()
        XCTAssertTrue(wait(timeout: patience) { !avatar.exists || avatar.frame.maxY < parts.frame.minY + 1 }, "the hero did not scroll away with the text (at \(avatar.frame))")
        settle(parts)
        assertControlPinned(in: app)
        snapshot("profile-scrolled")
        // The control works where it is pinned: a tap on 记忆 shows the memories at rest, and 规则 shows the rules at rest.
        app.buttons["记忆"].tap()
        XCTAssertTrue(element("memory.add", in: app).waitForExistence(timeout: patience), "记忆 shows no list\n\(app.debugDescription)")
        XCTAssertTrue(app.buttons["记忆"].isSelected, "the tap on 记忆 did not select it")
        XCTAssertTrue(wait(timeout: patience) { samePlace(parts.frame, rest) }, "the segmented control did not return under the hero in 记忆 (\(parts.frame), at rest \(rest))")
        assertControlUnderHero(in: app)
        app.buttons["规则"].tap()
        XCTAssertTrue(app.staticTexts["第30条规则"].waitForExistence(timeout: patience) || app.staticTexts["第1条规则"].waitForExistence(timeout: patience), "规则 does not show the long text again\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { parts.frame == rest }, "the segmented control did not return under the hero in 规则 (\(parts.frame), at rest \(rest))")

        // Scrolling up again pins it, and scrolling back brings the hero back with the control under it.
        app.swipeUp()
        app.swipeUp()
        XCTAssertTrue(wait(timeout: patience) { !avatar.exists || avatar.frame.maxY < parts.frame.minY + 1 }, "the hero did not scroll away with the text (at \(avatar.frame))")
        settle(parts)
        assertControlPinned(in: app)
        app.swipeDown()
        app.swipeDown()
        app.swipeDown()
        XCTAssertTrue(wait(timeout: patience) { avatar.exists && abs(avatar.frame.minY - avatarTop) < 1 }, "the hero did not come back (avatar at \(avatar.frame))")
        settle(parts)
        assertControlUnderHero(in: app)
        XCTAssertEqual(parts.frame, rest, "the segmented control did not come back to its place under the hero")

        // The stack is left with the baseline, as the other tests expect.
        ensureBaseline(in: app)
    }

    // MARK: The screen

    /// Taps the chat's avatar and waits for the page.
    @MainActor
    private func openProfile(in app: XCUIApplication) {
        let avatar = element("chat.header.avatar", in: app)
        tapWhenSettled(avatar, in: app, needsHittable: false)
        XCTAssertTrue(element("profile.page", in: app).waitForExistence(timeout: patience), "the avatar did not open the profile\n\(app.debugDescription)")
    }

    /// The standard back button of the page: the one in the navigation bar that is not 编辑.
    @MainActor
    private func backButton(in app: XCUIApplication) -> XCUIElement {
        app.navigationBars.buttons.matching(NSPredicate(format: "identifier == 'BackButton' OR label == '对话'")).firstMatch
    }

    /// The text in `container` that is highest up, which is the first line of the rules.
    @MainActor
    private func topmostText(in container: XCUIElement) -> XCUIElement? {
        container.staticTexts.allElementsBoundByIndex
            .filter { $0.exists && !$0.frame.isEmpty }
            .min { $0.frame.minY < $1.frame.minY }
    }

    /// Waits for the rules to load, and writes `baseline` unless the file holds exactly that: a new stack has Alfred's
    /// default text, and an earlier test may have left another. The editor is where the text is read from.
    @MainActor
    private func ensureBaseline(in app: XCUIApplication) {
        let edit = element("profile.edit", in: app)
        XCTAssertTrue(wait(timeout: patience) { edit.exists && edit.isEnabled }, "the rules did not load\n\(app.debugDescription)")
        tapWhenSettled(edit, in: app)
        let editor = element("profile.rules.editor", in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: patience), "the editor did not open\n\(app.debugDescription)")
        if editor.value as? String == baseline {
            tapWhenSettled(element("profile.cancel", in: app), in: app)
            XCTAssertTrue(editor.waitForNonExistence(timeout: patience), "the editor stayed after 取消\n\(app.debugDescription)")
            XCTAssertTrue(app.staticTexts[baselineHeading].waitForExistence(timeout: patience), "the baseline does not show\n\(app.debugDescription)")
            return
        }
        replaceText(in: editor, with: baseline, app: app)
        XCTAssertTrue(wait(timeout: patience) { editor.value as? String == baseline }, "the editor holds \(String(describing: editor.value))")
        tapWhenSettled(element("profile.save", in: app), in: app)
        XCTAssertTrue(app.staticTexts[baselineHeading].waitForExistence(timeout: patience), "the baseline was not saved\n\(app.debugDescription)")
        XCTAssertTrue(editor.waitForNonExistence(timeout: patience), "the editor stayed after the save")
    }

    @MainActor
    private func replaceText(in field: XCUIElement, with text: String, app: XCUIApplication) {
        let count = element("profile.rules.count", in: app)
        waitForRulesKeyboard(at: field, in: app)
        var initial: String?
        let ready = wait(timeout: patience) {
            initial = field.value as? String
            guard let initial, !initial.isEmpty else { return false }
            return count.exists && count.label == "\(initial.utf8.count) / 8192"
        }
        guard var remaining = initial, !remaining.isEmpty else {
            XCTFail("the initial rules were missing")
            return
        }
        guard ready else {
            XCTFail("the initial rules byte count did not match")
            return
        }

        func verify(_ expected: String, after stage: String) -> Bool {
            var textMatches = false
            let matched = wait(timeout: patience) {
                let value = field.value
                textMatches = value as? String == expected || (expected.isEmpty && value == nil)
                return field.isEnabled && textMatches && count.exists && count.label == "\(expected.utf8.count) / 8192"
            }
            guard matched else {
                if !field.isEnabled {
                    XCTFail("the rules editor was disabled after \(stage)")
                } else if !textMatches {
                    XCTFail("the rules text did not match after \(stage)")
                } else {
                    XCTFail("the rules byte count did not match after \(stage)")
                }
                return false
            }
            return true
        }

        while !remaining.isEmpty {
            let batch = min(32, remaining.count)
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: batch))
            remaining.removeLast(batch)
            let stage = remaining.isEmpty ? "clearing the editor" : "deleting a batch"
            guard verify(remaining, after: stage) else { return }
        }

        if !keyboardIsUp(in: app) {
            field.tap()
        }
        waitForRulesKeyboard(at: field, in: app)
        guard verify("", after: "settling the empty editor") else { return }
        field.typeText(text)
        guard verify(text, after: "typing the replacement") else { return }
    }

    @MainActor
    private func waitForRulesKeyboard(at field: XCUIElement, in app: XCUIApplication) {
        let keyboard = app.keyboards.firstMatch
        let window = app.windows.firstMatch.frame
        var previous: [CGRect] = []
        var steady = 0
        let settled = wait(timeout: patience) {
            guard let keys = (try? keyboard.snapshot())?.frame, keys.intersects(window),
                  let input = try? field.snapshot(), input.isEnabled, !input.frame.isEmpty,
                  window.contains(input.frame), input.frame.midY < keys.minY, field.isHittable else {
                previous = []
                steady = 0
                return false
            }
            let frames = [input.frame, keys]
            steady = frames == previous ? steady + 1 : 0
            previous = frames
            return steady >= 3
        }
        XCTAssertTrue(settled, "the rules editor and keyboard did not settle")
    }

    // MARK: The control's place

    /// The page at rest: the hero comes first, below the navigation bar, and the segmented control sits directly under his
    /// name, with nothing between them.
    @MainActor
    private func assertControlUnderHero(in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let avatar = element("profile.avatar", in: app)
        let name = element("profile.name", in: app)
        let parts = element("profile.parts", in: app)
        let bar = app.navigationBars.firstMatch.frame
        XCTAssertGreaterThanOrEqual(avatar.frame.minY, bar.maxY - 1, "the hero is not below the navigation bar (avatar \(avatar.frame), bar \(bar))", file: file, line: line)
        XCTAssertGreaterThanOrEqual(parts.frame.minY, name.frame.maxY - 1, "the segmented control (\(parts.frame)) is not under the name (\(name.frame))", file: file, line: line)
        XCTAssertLessThanOrEqual(parts.frame.minY - name.frame.maxY, 40, "the segmented control (\(parts.frame)) is not directly under the name (\(name.frame))", file: file, line: line)
    }

    /// The page scrolled, or the editor open: the segmented control sits at the bottom edge of the navigation bar.
    @MainActor
    private func assertControlPinned(in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let parts = element("profile.parts", in: app)
        let bar = app.navigationBars.firstMatch.frame
        XCTAssertEqual(parts.frame.minY - bar.maxY, pinnedGap, accuracy: 4, "the segmented control (\(parts.frame)) is not at the bottom edge of the navigation bar (\(bar))", file: file, line: line)
    }

    /// How far below the navigation bar's bottom edge the pinned control's top edge lies: the control's own padding.
    private let pinnedGap: CGFloat = 8

    /// Whether two frames are the same place on screen. The list and the scroll view lay the hero out a pixel apart, so
    /// the control sits a third of a point differently in the two parts.
    private func samePlace(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX - b.minX) <= 1 && abs(a.minY - b.minY) <= 1 && abs(a.width - b.width) <= 1 && abs(a.height - b.height) <= 1
    }

    /// Drags the page's content up by `points` and holds it there, so that it stops where the finger does instead of
    /// carrying on.
    @MainActor
    private func drag(upBy points: CGFloat, in app: XCUIApplication) {
        let start = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -points)), withVelocity: .slow, thenHoldForDuration: 0.5)
    }

    /// Drags the page until `control`'s top edge is at `y`. A drag loses its first points to the touch slop, so it goes in
    /// steps, looking again after each.
    @MainActor
    private func drag(_ control: XCUIElement, to y: CGFloat, in app: XCUIApplication) {
        for _ in 0..<4 {
            settle(control)
            let remaining = control.frame.minY - y
            if abs(remaining) <= 4 { return }
            drag(upBy: remaining + (remaining > 0 ? 10 : -10), in: app)
        }
        settle(control)
    }

    /// Waits for `target` to keep its frame over three looks in a row.
    @MainActor
    private func settle(_ target: XCUIElement) {
        var previous: CGRect?
        var steady = 0
        _ = wait(timeout: patience) {
            let frame = target.frame
            steady = frame == previous ? steady + 1 : 0
            previous = frame
            return steady >= 3
        }
    }

    // MARK: Behind the app's back

    private struct BehindTheApp: Error, CustomStringConvertible {
        let description: String
    }

    /// Replaces ALFRED.md through the workbench API with the device token of the pairing, as a second device would.
    @MainActor
    private func saveRulesBehindTheApp(_ text: String) throws {
        let pairing = try XCTUnwrap(ProcessInfo.processInfo.environment["ALFRED_PAIRING"])
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(pairing.utf8)) as? [String: Any])
        let server = try XCTUnwrap((object["server"] as? String).flatMap(URL.init(string:)))
        let token = try XCTUnwrap((object["device"] as? [String: Any])?["token"] as? String)

        func call(_ method: String, _ path: String, body: [String: Any]? = nil) throws -> Data {
            var request = URLRequest(url: server.appending(path: path))
            request.httpMethod = method
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let body {
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            nonisolated(unsafe) var outcome: Result<Data, any Error> = .failure(BehindTheApp(description: "no answer"))
            let done = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: request) { data, response, error in
                defer { done.signal() }
                if let error {
                    outcome = .failure(error)
                } else if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                    outcome = .success(data ?? Data())
                } else {
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    outcome = .failure(BehindTheApp(description: "\(method) \(path): \(status) \(String(decoding: data ?? Data(), as: UTF8.self))"))
                }
            }.resume()
            XCTAssertEqual(done.wait(timeout: .now() + patience), .success, "\(method) \(path) did not answer")
            return try outcome.get()
        }

        let current = try XCTUnwrap(try JSONSerialization.jsonObject(with: call("GET", "/api/rules")) as? [String: Any])
        let version = try XCTUnwrap(current["version"] as? String)
        _ = try call("POST", "/api/commands", body: ["type": "rules.save", "text": text, "version": version])
    }

    // MARK: Screenshots

    /// Saves a screenshot of the app as `<name>.png` when `ALFRED_SHOTS` names a directory, in the appearance the device has.
    /// The test cannot switch it (`XCUIDevice.shared.appearance` did not take effect on the screens of this app): run with
    /// `xcrun simctl ui <udid> appearance dark` for the dark ones, into another directory.
    @MainActor
    private func snapshot(_ name: String) {
        guard let directory = ProcessInfo.processInfo.environment["ALFRED_SHOTS"], !directory.isEmpty else { return }
        let folder = URL(fileURLWithPath: directory, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // The bars and the avatar's cover settle.
        usleep(1_000_000)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: folder.appending(path: name + ".png"))
    }

    // MARK: Pairing

    /// Launches the app, pairs it with the stack from the environment, and returns once the chat is connected.
    @MainActor
    private func launchPaired() throws -> XCUIApplication {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false
        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        allowAlfredNotifications(waiting: 3)
        return app
    }

    // MARK: Waiting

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

    /// Taps `target` once it has kept the same frame over three looks in a row, and is hittable when `needsHittable`: a
    /// control that is still moving, in a bar that is changing or under the keyboard, gets a tap that lands somewhere else.
    /// The chat's avatar is not always reported hittable although a tap on it works (it is a button over the list, with a
    /// video layer in it), so that one is tapped on its frame alone and the page it opens is the check.
    @MainActor
    private func tapWhenSettled(_ target: XCUIElement, in app: XCUIApplication, needsHittable: Bool = true) {
        XCTAssertTrue(target.waitForExistence(timeout: patience), "the element to tap is not there\n\(app.debugDescription)")
        var previous: CGRect?
        var steady = 0
        let settled = wait(timeout: patience) {
            let frame = target.frame
            steady = ((target.isHittable || !needsHittable) && frame == previous) ? steady + 1 : 0
            previous = frame
            return steady >= 3
        }
        XCTAssertTrue(settled, "\(target.identifier) did not come to rest and become hittable (frame \(target.frame), hittable \(target.isHittable))\n\(app.debugDescription)")
        target.tap()
    }
}
