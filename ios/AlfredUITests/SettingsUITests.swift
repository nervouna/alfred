import XCTest

/// Pairs the app with a running `node scripts/app-dev.ts` and works the 设置 tab: it is the fifth tab and shows every row;
/// a change of the model and the typed daily and monthly caps is shown at once, again after leaving the tab and after pulling to refresh,
/// and after the app is started again, and 全部恢复默认 returns them; a model changed in the tab shows in the chat's
/// `/status` and one changed by `/model` in the chat shows in the tab; 取消配对 asks first and, confirmed, returns to the
/// pairing screen; the 朗读 section has its switch, on, the server's 声音 picker and the phone's 备用声音 picker, and a voice chosen in the first is kept
/// by Alfred and returns with 全部恢复默认. The pairing comes from the environment variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to
/// xcodebuild); without it the tests skip themselves.
///
/// None of the tests runs the model: `/status` and `/model` are answered by Alfred itself, and the daily generation of
/// ideas is never turned on. The tests change the stack's model and leave it on haiku, which is what `app-dev` starts
/// with, so the tests that do run the model stay cheap.
///
/// When `ALFRED_SHOTS` names a directory (pass `TEST_RUNNER_ALFRED_SHOTS`), the tests save screenshots of the tab there.
final class SettingsUITests: XCTestCase {
    private let patience: TimeInterval = 30

    /// What the plain `app-dev` stack starts the chat's model on, and what the tests leave it on.
    private let stackModel = "Haiku"

    /// What the picker calls a tier on this stack, which runs Anthropic's models: `Opus` is `Claude Opus 5.5`.
    private func named(_ tier: String) -> String {
        "Claude \(tier) 5.5"
    }

    @MainActor
    func test1TheTabIsTheFifthAndShowsEveryRow() throws {
        let app = try launchPaired()
        allowAlfredNotifications(waiting: 5)

        let labels = app.tabBars.buttons.allElementsBoundByIndex.map(\.label)
        XCTAssertEqual(labels, ["对话", "任务", "文档", "想法", "设置"], "the tabs are not the five in order\n\(app.debugDescription)")
        openTab("设置", in: app)
        XCTAssertTrue(app.tabBars.buttons["设置"].isSelected, "the 设置 tab did not open")
        XCTAssertTrue(app.navigationBars["设置"].waitForExistence(timeout: patience), "the tab is not titled 设置\n\(app.debugDescription)")
        XCTAssertTrue(element("settings.model", in: app).waitForExistence(timeout: patience), "the settings did not load\n\(app.debugDescription)")
        snapshot("1a-top")

        // Every row, found by scrolling: the list builds a row only once it is scrolled to.
        for id in [
            "settings.model", "settings.dailyBudget", "settings.monthlyBudget", "settings.runBudget", "settings.spentToday", "settings.spentMonth", "settings.sessionIdleHours",
            "settings.compactTokens", "settings.memoryScanMinutes", "settings.memoryScanBudget", "settings.ideasEnabled",
            "settings.notifications", "settings.notifications.open", "settings.server", "settings.device", "settings.unpair",
            "settings.version",
        ] {
            XCTAssertTrue(find(element(id, in: app), in: app, timeout: patience), "no \(id) row\n\(app.debugDescription)")
        }
        XCTAssertTrue(element("settings.menu", in: app).exists, "no menu in the bar")

        // What the plain stack holds: the daily generation of ideas is off, so there is no time row, and the values are
        // Alfred's defaults.
        XCTAssertEqual(try reading("settings.ideasEnabled", in: app).value, "0", "the daily generation should be off on this stack")
        XCTAssertFalse(element("settings.ideasAt", in: app).exists, "a time row shows while the generation is off")
        let expected = [
            ("settings.monthlyBudget", "$200.00"), ("settings.runBudget", "$10.00"), ("settings.compactTokens", "100k"), ("settings.sessionIdleHours", "4 小时"),
            ("settings.memoryScanMinutes", "1 小时"), ("settings.memoryScanBudget", "$0.10"),
        ]
        for (id, shown) in expected {
            let row = try reading(id, in: app).text
            XCTAssertTrue(row.contains(shown), "\(id) does not show \(shown): \(row)")
        }
        // The spend rows show a dollar amount, or — when the server sends none.
        for id in ["settings.spentToday", "settings.spentMonth"] {
            let row = try reading(id, in: app).text
            XCTAssertTrue(row.contains("$") || row.contains("—"), "\(id) shows no amount: \(row)")
        }

        // The notification state, the pairing, the version.
        let notifications = element("settings.notifications", in: app)
        scrollBetweenBars(notifications, in: app)
        // The row says 已开启 once the owner has answered the system's question: until then the system does not tell the app
        // anything, so the test answers it whenever it turns up.
        let allowed = wait(timeout: patience) {
            allowAlfredNotifications()
            return (try? notifications.snapshot())?.label.contains("已开启") == true
        }
        snapshot("1c-notifications")
        XCTAssertTrue(
            allowed,
            "the notification state is not 已开启 after Allow: \(element("settings.notifications", in: app).label)\n\(XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.debugDescription)"
        )
        let server = try reading("settings.server", in: app).text
        XCTAssertTrue(server.contains("127.0.0.1"), "the server's host is not shown: \(server)")
        let device = try reading("settings.device", in: app).text
        XCTAssertGreaterThan(device.count, "设备, ".count, "the device id is not shown: \(device)")
        let version = try reading("settings.version", in: app).text.trimmingCharacters(in: .whitespaces)
        XCTAssertNotNil(version.range(of: #"^版本 \S+ \(\S+ · \S+\)$"#, options: .regularExpression), "the version line is not 版本 <version> (<build> · <commit>): \(version)")
        snapshot("1b-bottom")
    }

    @MainActor
    func test2AChangeIsShownAtOnceAndKeptAndResettingAllReturnsIt() throws {
        let app = try launchPaired()
        openTab("设置", in: app)
        let daily = element("settings.dailyBudget", in: app)
        XCTAssertTrue(daily.waitForExistence(timeout: patience), "the settings did not load\n\(app.debugDescription)")

        // Start from Alfred's defaults, whatever an earlier run left on the stack: `before` is the default cap.
        resetAllSettings(in: app)
        XCTAssertTrue(wait(timeout: patience) { text(of: element("settings.model", in: app)).contains("Sonnet") }, "the model did not return to Sonnet")
        let before = try XCTUnwrap(dollars(daily), "the daily cap shows no amount: \(text(of: daily))")
        XCTAssertNotEqual(before, 3, "this test types $3 and needs the default to be something else")
        let monthly = element("settings.monthlyBudget", in: app)
        XCTAssertTrue(find(monthly, in: app, timeout: patience), "no monthly cap row\n\(app.debugDescription)")
        let monthlyBefore = try XCTUnwrap(dollars(monthly), "the monthly cap shows no amount: \(text(of: monthly))")
        XCTAssertNotEqual(monthlyBefore, 40, "this test types $40 and needs the default to be something else")

        // The model and the caps change: the caps are typed, a value no step of the old steppers reached.
        choose(named("Opus"), from: "settings.model", in: app)
        try type("3", into: "settings.dailyBudget", in: app)
        XCTAssertTrue(wait(timeout: patience) { dollars(daily) == 3 }, "the cap does not show $3: \(text(of: daily))\n\(app.debugDescription)")
        try type("40", into: "settings.monthlyBudget", in: app)
        XCTAssertTrue(wait(timeout: patience) { dollars(monthly) == 40 }, "the monthly cap does not show $40: \(text(of: monthly))\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { text(of: element("settings.model", in: app)).contains("Opus") }, "the model does not show Opus")
        snapshot("2a-changed")

        // Leaving the tab and coming back shows them again.
        openTab("对话", in: app)
        openTab("设置", in: app)
        XCTAssertTrue(element("settings.dailyBudget", in: app).waitForExistence(timeout: patience), "the tab came back empty\n\(app.debugDescription)")
        XCTAssertEqual(dollars(element("settings.dailyBudget", in: app)), 3, "the cap is gone after leaving the tab")
        XCTAssertTrue(text(of: element("settings.model", in: app)).contains("Opus"), "the model is gone after leaving the tab")

        // So does pulling to refresh, once the save has reached Alfred.
        settle(seconds: 3)
        pullToRefresh(in: app)
        XCTAssertEqual(dollars(element("settings.dailyBudget", in: app)), 3, "the cap is gone after refreshing")
        XCTAssertTrue(wait(timeout: patience) { dollars(element("settings.monthlyBudget", in: app)) == 40 }, "the monthly cap is gone after refreshing: \(text(of: element("settings.monthlyBudget", in: app)))")
        XCTAssertTrue(text(of: element("settings.model", in: app)).contains("Opus"), "the model is gone after refreshing")

        // And the app started again reads them from Alfred, which kept them.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.tabBars.buttons["设置"].waitForExistence(timeout: patience), "the app did not come back paired\n\(app.debugDescription)")
        openTab("设置", in: app)
        XCTAssertTrue(wait(timeout: patience) { dollars(element("settings.dailyBudget", in: app)) == 3 }, "Alfred did not keep the cap: \(text(of: element("settings.dailyBudget", in: app)))\n\(app.debugDescription)")
        XCTAssertTrue(text(of: element("settings.model", in: app)).contains("Opus"), "Alfred did not keep the model")

        // 全部恢复默认 asks first. Declining changes nothing.
        let resetAll = menuItem("全部恢复默认", id: "settings.resetAll", in: app)
        XCTAssertTrue(resetAll.isEnabled, "全部恢复默认 is off while settings are changed")
        tapWhenSettled(resetAll, in: app)
        let confirm = app.sheets.buttons["全部恢复默认"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        dismissDialog(in: app)
        XCTAssertTrue(confirm.waitForNonExistence(timeout: patience), "the confirmation stayed")
        XCTAssertEqual(dollars(element("settings.dailyBudget", in: app)), 3, "declining reset something")

        // Confirming returns every setting to its default.
        tapWhenSettled(menuItem("全部恢复默认", id: "settings.resetAll", in: app), in: app)
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        tapWhenSettled(confirm, in: app)
        XCTAssertTrue(wait(timeout: patience) { dollars(element("settings.dailyBudget", in: app)) == before }, "the cap did not return to $\(before): \(text(of: element("settings.dailyBudget", in: app)))\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { text(of: element("settings.model", in: app)).contains("Sonnet") }, "the model did not return to Sonnet")
        XCTAssertTrue(wait(timeout: patience) { dollars(element("settings.monthlyBudget", in: app)) == monthlyBefore }, "the monthly cap did not return to $\(monthlyBefore): \(text(of: element("settings.monthlyBudget", in: app)))")
        let disabled = menuItem("全部恢复默认", id: "settings.resetAll", in: app)
        XCTAssertTrue(wait(timeout: patience) { !disabled.isEnabled }, "全部恢复默认 stays on with every setting at its default")
        dismissMenu(in: app)
        snapshot("2b-reset")

        // The tests after this one run the model on haiku, as the stack started.
        choose(named(stackModel), from: "settings.model", in: app)
        XCTAssertTrue(wait(timeout: patience) { text(of: element("settings.model", in: app)).contains(self.stackModel) }, "the model is not back on \(stackModel)")
        settle(seconds: 2)
    }

    @MainActor
    func test3TheModelFollowsTheChatBothWays() throws {
        let app = try launchPaired()
        openTab("设置", in: app)
        XCTAssertTrue(element("settings.model", in: app).waitForExistence(timeout: patience), "the settings did not load\n\(app.debugDescription)")

        // A model chosen in the tab is the one /status names.
        choose(named("Opus"), from: "settings.model", in: app)
        settle(seconds: 2)
        openTab("对话", in: app)
        var known = messageIds(in: app)
        send("/status", in: app)
        let status = newReply(known, containing: "模型：opus", in: app)
        XCTAssertTrue(status.waitForExistence(timeout: patience), "/status does not name opus\n\(app.debugDescription)")

        // A model chosen by /model in the chat shows in the tab, which did not have to be reloaded.
        known = messageIds(in: app)
        send("/model \(stackModel.lowercased())", in: app)
        XCTAssertTrue(newReply(known, containing: "已切换到 \(stackModel.lowercased())", in: app).waitForExistence(timeout: patience), "/model was not answered\n\(app.debugDescription)")
        openTab("设置", in: app)
        XCTAssertTrue(
            wait(timeout: patience) { text(of: element("settings.model", in: app)).contains(self.stackModel) },
            "the tab does not show \(stackModel): \(text(of: element("settings.model", in: app)))\n\(app.debugDescription)"
        )
        snapshot("3-model-from-chat")
    }

    @MainActor
    func test4UnpairingAsksFirstAndReturnsToThePairingScreen() throws {
        let app = try launchPaired()
        openTab("设置", in: app)
        let unpair = element("settings.unpair", in: app)
        XCTAssertTrue(find(unpair, in: app, timeout: patience), "no 取消配对 row\n\(app.debugDescription)")
        scrollBetweenBars(unpair, in: app)

        // It asks. Declining leaves the app paired.
        tapWhenSettled(unpair, in: app)
        let confirm = app.sheets.buttons["取消配对"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        snapshot("4-unpair-dialog")
        dismissDialog(in: app)
        XCTAssertTrue(confirm.waitForNonExistence(timeout: patience), "the confirmation stayed")
        XCTAssertFalse(app.buttons["粘贴配对信息"].exists, "the app unpaired without being asked")
        XCTAssertTrue(app.tabBars.buttons["设置"].exists)

        // Confirming returns to the pairing screen.
        scrollBetweenBars(unpair, in: app)
        tapWhenSettled(unpair, in: app)
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        tapWhenSettled(confirm, in: app)
        XCTAssertTrue(app.buttons["粘贴配对信息"].waitForExistence(timeout: patience), "the app did not return to pairing\n\(app.debugDescription)")
        XCTAssertFalse(app.tabBars.buttons["设置"].exists, "the tabs stayed after unpairing")
    }

    @MainActor
    func test5TheSpeechSectionHasTheSwitchAndTheVoice() throws {
        let app = try launchPaired()
        openTab("设置", in: app)
        XCTAssertTrue(app.navigationBars["设置"].waitForExistence(timeout: patience), "the tab is not titled 设置\n\(app.debugDescription)")
        // The switch and the 备用声音 picker are the phone's own, so they show whether or not Alfred's settings have loaded.
        // The simulator may have few voices: the picker is there, whatever it lists. The 声音 picker is Alfred's: this stack
        // sends its list of voices.
        let speaks = element("speakReplies", in: app)
        XCTAssertTrue(find(speaks, in: app, timeout: patience), "no 朗读语音回复 switch\n\(app.debugDescription)")
        XCTAssertTrue(find(element("settings.speechVoice", in: app), in: app, timeout: patience), "no 声音 picker\n\(app.debugDescription)")
        XCTAssertTrue(find(element("speechFallbackVoice", in: app), in: app, timeout: patience), "no 备用声音 picker\n\(app.debugDescription)")
        scrollBetweenBars(speaks, in: app)
        XCTAssertEqual(speaks.value as? String, "1", "reading replies aloud is not on by default")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == '朗读'")).firstMatch.exists, "the section is not titled 朗读\n\(app.debugDescription)")
        snapshot("5-speech")
    }

    @MainActor
    func test6ATypedCapOutOfRangeIsRefusedInPlaceAndChangesNothing() throws {
        let app = try launchPaired()
        openTab("设置", in: app)
        let daily = element("settings.dailyBudget", in: app)
        XCTAssertTrue(daily.waitForExistence(timeout: patience), "the settings did not load\n\(app.debugDescription)")
        let before = try XCTUnwrap(dollars(daily), "the daily cap shows no amount: \(text(of: daily))")

        try type("101", into: "settings.dailyBudget", in: app)
        let refusal = element("settings.dailyBudget.refusal", in: app)
        XCTAssertTrue(refusal.waitForExistence(timeout: patience), "no refusal under the cap\n\(app.debugDescription)")
        XCTAssertTrue(refusal.label.contains("$1.00") && refusal.label.contains("$100.00"), "the refusal does not say the range: \(refusal.label)")
        XCTAssertEqual(dollars(daily), before, "the field shows another cap than Alfred's: \(text(of: daily))")
        snapshot("6-refused")

        // Nothing was sent: Alfred still has the cap after the list is read again.
        settle(seconds: 3)
        pullToRefresh(in: app)
        XCTAssertEqual(dollars(element("settings.dailyBudget", in: app)), before, "the cap changed after refreshing")
    }

    @MainActor
    func test7AVoiceChosenForTheServerIsKeptAndResettingAllReturnsIt() throws {
        let app = try launchPaired()
        openTab("设置", in: app)
        XCTAssertTrue(element("settings.model", in: app).waitForExistence(timeout: patience), "the settings did not load\n\(app.debugDescription)")
        resetAllSettings(in: app)
        let voice = element("settings.speechVoice", in: app)
        XCTAssertTrue(find(voice, in: app, timeout: patience), "no 声音 picker\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { voiceText(in: app).contains("电台主持") }, "the default voice is not 电台主持: \(voiceText(in: app))")

        choose("新闻主播", from: "settings.speechVoice", in: app)
        XCTAssertTrue(wait(timeout: patience) { voiceText(in: app).contains("新闻主播") }, "the voice does not show 新闻主播: \(voiceText(in: app))")
        snapshot("7a-voice")

        // Alfred holds it: it is still there after the list is read again.
        settle(seconds: 3)
        pullToRefresh(in: app)
        XCTAssertTrue(wait(timeout: patience) { voiceText(in: app).contains("新闻主播") }, "the voice changed after refreshing")

        resetAllSettings(in: app)
        XCTAssertTrue(wait(timeout: patience) { voiceText(in: app).contains("电台主持") }, "the voice did not return to 电台主持")
    }

    /// What the 声音 row says. The list builds a row only once it is scrolled to, so the row is scrolled to first.
    @MainActor
    private func voiceText(in app: XCUIApplication) -> String {
        let row = element("settings.speechVoice", in: app)
        scrollBetweenBars(row, in: app)
        return text(of: row)
    }

    // MARK: Controls

    /// Picks `option` in the menu of the picker `id`.
    @MainActor
    private func choose(_ option: String, from id: String, in app: XCUIApplication) {
        let picker = element(id, in: app)
        scrollBetweenBars(picker, in: app)
        tapWhenSettled(picker, in: app)
        let item = app.buttons.matching(NSPredicate(format: "label == %@", option)).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: patience), "the picker \(id) has no \(option)\n\(app.debugDescription)")
        tapWhenSettled(item, in: app)
        XCTAssertTrue(item.waitForNonExistence(timeout: patience), "the menu of \(id) stayed open")
    }

    /// Types `amount` into the cap field `id`, replacing what it holds, and leaves the field with 完成.
    @MainActor
    private func type(_ amount: String, into id: String, in app: XCUIApplication) throws {
        let field = element(id, in: app)
        scrollBetweenBars(field, in: app)
        let current = try XCTUnwrap(dollars(field), "the cap did not show a dollar amount")
        let formatted = String(format: "$%.2f", current)
        let editable = String(format: "%g", current)
        let title = id == "settings.dailyBudget" ? "每日上限" : "每月上限"
        let bar = app.navigationBars["设置"]
        let tabs = app.tabBars.firstMatch
        let done = app.buttons["完成"].firstMatch
        XCTAssertEqual(field.value as? String, formatted, "the cap did not start in display format")
        focusBudgetField(field, showing: formatted, done: done, in: app, timeout: patience, tapX: 0.99) { frame in
            guard bar.exists, tabs.exists, tabs.buttons["设置"].isSelected, field.label == title,
                  frame.minY >= bar.frame.maxY, frame.maxY <= tabs.frame.minY else { return nil }
            return [bar.frame, tabs.frame]
        }
        XCTAssertTrue(wait(timeout: patience) { field.value as? String == editable }, "the cap did not switch to the plain amount")
        XCTAssertTrue(done.waitForExistence(timeout: patience), "the field \(id) opened no decimal keyboard")
        waitForEditingKeyboard(at: field, in: app, timeout: patience)
        XCTAssertTrue(done.wait(for: \.isHittable, toEqual: true, timeout: patience), "the cap field lost focus")
        XCTAssertEqual(field.value as? String, editable, "the plain amount changed before editing")
        // The field starts from the plain number; the cursor lands at its end.
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: editable.count) + amount)
        XCTAssertTrue(wait(timeout: patience) { field.value as? String == amount }, "the cap field did not hold the typed amount")
        tapWhenSettled(done, in: app)
        XCTAssertTrue(done.waitForNonExistence(timeout: patience), "the keyboard of \(id) stayed up")
        XCTAssertTrue(wait(timeout: patience) { !keyboardIsUp(in: app) }, "the decimal pad stayed up")
    }

    /// A row scrolled between the bars, with what it says and its value. The list builds a row only once it is scrolled to,
    /// so a row read after others were is found again first.
    @MainActor
    private func reading(_ id: String, in app: XCUIApplication) throws -> (text: String, value: String?) {
        let row = element(id, in: app)
        scrollBetweenBars(row, in: app)
        return (text(of: row), row.value as? String)
    }

    /// What a row says: its label and its value.
    @MainActor
    private func text(of row: XCUIElement) -> String {
        [row.label, row.value as? String].compactMap { $0 }.joined(separator: " ")
    }

    /// The amount a cap row shows, in dollars.
    @MainActor
    private func dollars(_ row: XCUIElement) -> Double? {
        guard row.exists, let range = text(of: row).range(of: #"\$([0-9]+(\.[0-9]+)?)"#, options: .regularExpression) else { return nil }
        return Double(text(of: row)[range].dropFirst())
    }

    /// Closes a confirmation dialog without choosing. The dialog is a popover with no cancel button, so a tap beside it does.
    @MainActor
    private func dismissDialog(in app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.2)).tap()
    }

    /// 全部恢复默认, confirmed. Nothing happens when every setting is at its default and the item is off.
    @MainActor
    private func resetAllSettings(in app: XCUIApplication) {
        let item = menuItem("全部恢复默认", id: "settings.resetAll", in: app)
        guard item.isEnabled else {
            dismissMenu(in: app)
            return
        }
        tapWhenSettled(item, in: app)
        let confirm = app.sheets.buttons["全部恢复默认"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        tapWhenSettled(confirm, in: app)
        XCTAssertTrue(confirm.waitForNonExistence(timeout: patience), "the confirmation stayed")
    }

    /// Opens the menu in the navigation bar and returns one of its items: found by its identifier, or by its name.
    @MainActor
    private func menuItem(_ title: String, id: String, in app: XCUIApplication) -> XCUIElement {
        let menu = element("settings.menu", in: app).exists ? element("settings.menu", in: app) : app.navigationBars.buttons["更多"]
        XCTAssertTrue(menu.waitForExistence(timeout: patience), "no menu in the bar\n\(app.debugDescription)")
        menu.tap()
        let byId = element(id, in: app)
        let item = byId.waitForExistence(timeout: 3) ? byId : app.buttons[title]
        XCTAssertTrue(item.waitForExistence(timeout: patience), "no \(title) in the menu\n\(app.debugDescription)")
        return item
    }

    /// Closes a menu by tapping beside it.
    @MainActor
    private func dismissMenu(in app: XCUIApplication) {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
    }

    /// Lets a save that is out reach Alfred: a tap is sent half a second later.
    @MainActor
    private func settle(seconds: TimeInterval) {
        usleep(UInt32(seconds * 1_000_000))
    }

    /// Pulls the list down from its top, which reads the settings again.
    @MainActor
    private func pullToRefresh(in app: XCUIApplication) {
        for _ in 0..<3 { app.swipeDown() }
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)))
        settle(seconds: 1.5)
    }

    // MARK: The chat

    @MainActor
    private func send(_ text: String, in app: XCUIApplication) {
        let field = element("composer", in: app)
        XCTAssertTrue(field.waitForExistence(timeout: patience), "no composer\n\(app.debugDescription)")
        field.tap()
        field.typeText(text)
        app.buttons["发送"].tap()
    }

    /// The identifiers of the stored messages on screen: `message.in.<id>` or `message.out.<id>`.
    @MainActor
    private func messageIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.'"))
            .allElementsBoundByIndex.map(\.identifier)
            .filter { $0.hasPrefix("message.in.") || $0.hasPrefix("message.out.") }
    }

    /// A stored message from Alfred that is not among `known` and says `fragment`.
    @MainActor
    private func newReply(_ known: [String], containing fragment: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH 'message.out.' AND NOT (identifier IN %@) AND label CONTAINS %@", known, fragment)
        ).firstMatch
    }

    // MARK: Waiting and scrolling

    /// Whether `target` turns up in the list within `timeout`, scrolling a step towards it at each look: down first, and
    /// back up when the end is reached. The list builds a row only once it is scrolled to.
    @MainActor
    private func find(_ target: XCUIElement, in app: XCUIApplication, timeout: TimeInterval) -> Bool {
        if (try? target.snapshot()) != nil { return true }
        let top = app.navigationBars.firstMatch.frame.maxY
        let bottom = app.tabBars.firstMatch.frame.minY
        let last = element("settings.version", in: app)
        let distance = (bottom - top) * 0.6
        var towardEnd = true
        return wait(timeout: timeout) {
            if let frame = (try? last.snapshot())?.frame, !frame.isEmpty, frame.minY < bottom {
                towardEnd = false
            }
            drag(by: towardEnd ? -distance : distance, between: top, and: bottom, in: app)
            return (try? target.snapshot()) != nil
        }
    }

    /// Scrolls the list until `target` lies between the navigation bar and the tab bar, and waits for the list to stop.
    /// The bars are glass, so XCUITest counts a row under one as hittable, but a tap there lands on the bar.
    @MainActor
    private func scrollBetweenBars(_ target: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(find(target, in: app, timeout: patience), "the element to scroll to is not there\n\(app.debugDescription)")
        let top = app.navigationBars.firstMatch.frame.maxY
        let bottom = app.tabBars.firstMatch.frame.minY
        var previous: CGRect?
        XCTAssertTrue(wait(timeout: patience) {
            guard let frame = (try? target.snapshot())?.frame, !frame.isEmpty else {
                previous = nil
                return false
            }
            defer { previous = frame }
            if frame.minY < top || frame.maxY > bottom {
                // A swipe carries a row the whole way across the gap between the bars and back, so the loop would
                // swing for ever: drag by the distance to the middle of the gap instead.
                drag(by: (top + bottom - frame.height) / 2 - frame.minY, between: top, and: bottom, in: app)
                return false
            }
            return frame == previous
        }, "the element did not come to rest between the bars\n\(app.debugDescription)")
    }

    /// Drags the list down by `points` (up when negative) along a line between the bars and holds it there, so that it
    /// stops where the finger does. The drag loses its first points to the touch slop: the caller looks again.
    @MainActor
    private func drag(by points: CGFloat, between top: CGFloat, and bottom: CGFloat, in app: XCUIApplication) {
        let window = app.windows.firstMatch.frame
        let reach = min(abs(points), (bottom - top) * 0.8)
        let middle = (top + bottom) / 2
        let direction: CGFloat = points < 0 ? -1 : 1
        let from = CGVector(dx: 0.05, dy: (middle - direction * reach / 2) / window.height)
        let start = app.windows.firstMatch.coordinate(withNormalizedOffset: from)
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: direction * reach)), withVelocity: .slow, thenHoldForDuration: 0.5)
    }

    /// Taps `target` once it is hittable and has kept the same frame over three looks in a row: a menu or a dialog that
    /// is still opening puts its buttons somewhere else than where the tap is computed.
    @MainActor
    private func tapWhenSettled(_ target: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(target.waitForExistence(timeout: patience), "the element to tap is not there\n\(app.debugDescription)")
        var previous: CGRect?
        var steady = 0
        let settled = wait(timeout: patience) {
            let frame = target.frame
            steady = (target.isHittable && frame == previous) ? steady + 1 : 0
            previous = frame
            return steady >= 3
        }
        XCTAssertTrue(settled, "the element did not come to rest and become hittable\n\(app.debugDescription)")
        target.tap()
    }

    // MARK: Screenshots

    /// Saves a screenshot of the app when `ALFRED_SHOTS` names a directory.
    @MainActor
    private func snapshot(_ name: String) {
        guard let directory = ProcessInfo.processInfo.environment["ALFRED_SHOTS"], !directory.isEmpty else { return }
        let folder = URL(fileURLWithPath: directory, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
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
        allowAlfredNotifications()
        return app
    }

    // MARK: Waiting

    /// Opens a tab. The composer keeps the keyboard after a send, and the keyboard covers the tab bar, so it goes first.
    @MainActor
    private func openTab(_ name: String, in app: XCUIApplication) {
        if keyboardIsUp(in: app) {
            let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98))
            top.press(forDuration: 0.1, thenDragTo: bottom)
            XCTAssertTrue(wait(timeout: patience) { !keyboardIsUp(in: app) }, "the keyboard stayed up\n\(app.debugDescription)")
        }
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
}
