import XCTest

/// Pairs the app with a running `scripts/app-dev.ts` and chats with it. The pairing comes from the environment
/// variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to xcodebuild); without it the test skips itself,
/// so CI and plain test runs need no stack. `/status` costs nothing, the second message runs the model.
final class ChatUITests: XCTestCase {
    /// How long to wait for the app or the server, which answers a command without a model. A server under load can
    /// take several seconds.
    private let patience: TimeInterval = 30
    /// How long to wait for a reply that needs a model call.
    private let modelPatience: TimeInterval = 120

    @MainActor
    func testPairThenChat() async throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience))

        // The stream replays what an earlier run left on the stack, and the list renders only what is near the
        // screen, so each step looks for a reply that was not there before it.
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        // A command: the reply comes from Alfred without a model call.
        let beforeStatus = messageIds(in: app)
        send("/status", in: app)
        let statusReply = newReply(beforeStatus, containing: "模型", in: app)
        XCTAssertTrue(statusReply.waitForExistence(timeout: patience), "no /status reply\n\(app.debugDescription)")

        // A message the model answers.
        let beforeAsk = messageIds(in: app)
        send("用一句话介绍你自己", in: app)
        let answer = newReply(beforeAsk, in: app)
        XCTAssertTrue(answer.waitForExistence(timeout: modelPatience), "Alfred did not answer\n\(app.debugDescription)")
        XCTAssertFalse(answer.label.isEmpty)

        // Out of the app and back: what happened meanwhile is there once the stream resumes.
        let beforeBackground = messageIds(in: app)
        XCUIDevice.shared.press(.home)
        let marker = "/status " + UUID().uuidString.prefix(6).lowercased()
        let status = try await Self.sendFromOutside(marker, pairing: pairing)
        XCTAssertEqual(status, 202)
        sleep(2)
        app.activate()
        let echoed = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND label == %@", marker)).firstMatch
        XCTAssertTrue(echoed.waitForExistence(timeout: patience), "the stream did not resume with what happened in the background\n\(app.debugDescription)")
        let missed = newReply(beforeBackground, containing: "模型", in: app)
        XCTAssertTrue(missed.waitForExistence(timeout: patience), "the reply to the message sent in the background is missing")
    }

    /// The attach button offers photos and files, and is the way to the pickers.
    @MainActor
    func testTheAttachMenuOffersPhotosAndFiles() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")

        let attach = app.buttons["添加附件"]
        XCTAssertTrue(attach.waitForExistence(timeout: patience))
        attach.tap()
        XCTAssertTrue(app.buttons["照片"].waitForExistence(timeout: patience), "no 照片 in the attach menu\n\(app.debugDescription)")
        XCTAssertTrue(app.buttons["文件"].exists, "no 文件 in the attach menu\n\(app.debugDescription)")
        // Nothing is chosen, so nothing is attached and the send button stays off.
        XCTAssertEqual(app.otherElements.matching(identifier: "attachment.chip").count, 0)
    }

    /// The composer is one glass field (`composer.field`): the attach and send buttons sit inside its frame, the send
    /// button only while there is something to send, and both stay at the bottom as the text grows. While the field is
    /// blank, the send button's place holds the microphone, inside the field at its trailing edge. It needs no model.
    @MainActor
    func testTheComposerIsOneFieldHoldingTheAttachAndSendButtons() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launchArguments.append("-AlfredTestComposerLayout")
        app.launch()
        pairAlfred(app, pairing: pairing)
        let input = composer(in: app)
        XCTAssertTrue(input.waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }
        let known = messageIds(in: app)
        let sent = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND NOT (identifier IN %@)", known)
        )

        let field = app.descendants(matching: .any).matching(identifier: "composer.field").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: patience), "no composer.field\n\(app.debugDescription)")
        let attach = app.buttons["添加附件"]
        let send = app.buttons["发送"]
        XCTAssertTrue(attach.waitForExistence(timeout: patience))

        // Blank: a single line, 44 pt high, with the attach button inside it and no send button at all.
        XCTAssertEqual(field.frame.height, 44, accuracy: 1, "a single line should be 44 pt high")
        assertInside(attach, field.frame)
        let blank = composerBounds(in: app)
        XCTAssertEqual(blank.height, 44, accuracy: 1)
        assertInside(attach, blank)
        XCTAssertFalse(send.exists, "the send button should not exist while the field is blank\n\(app.debugDescription)")

        // Something typed: the send button appears, inside the field and at its trailing edge.
        input.tap()
        XCTAssertTrue(wait(timeout: patience) { keyboardIsUp(in: app) }, "the keyboard did not appear")
        var draft = "你好"
        input.typeText(draft)
        assertDraft(draft, in: input)
        XCTAssertTrue(send.waitForExistence(timeout: patience), "no send button after typing\n\(app.debugDescription)")
        let singleLine = waitUntilStill(field, attach, send, in: app)
        XCTAssertEqual(singleLine.height, 44, accuracy: 1)
        assertInside(attach, field.frame)
        assertInside(send, field.frame)
        assertInside(attach, singleLine)
        assertInside(send, singleLine)
        XCTAssertGreaterThan(send.frame.midX, input.frame.midX, "the send button should be at the trailing edge")

        // Three lines: the field grows, and both buttons stay at the bottom, by the last line.
        let keyboard = app.keyboards.firstMatch
        for line in ["二", "三"] {
            waitUntilStill(keyboard, field, input, in: app)
            XCTAssertTrue(keyboardIsUp(in: app), "the keyboard disappeared before Shift-Return")
            assertDraft(draft, in: input)
            input.typeKey("\n", modifierFlags: .shift)
            draft += "\n"
            assertDraft(draft, in: input)
            XCTAssertEqual(sent.count, 0, "Shift-Return sent the draft")
            waitUntilStill(field, input, in: app)
            if !keyboardIsUp(in: app) {
                let frame = input.frame
                XCTAssertTrue(!frame.isEmpty && app.windows.firstMatch.frame.contains(frame), "the input is outside the window")
                input.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)).tap()
                XCTAssertTrue(wait(timeout: patience) { keyboardIsUp(in: app) }, "the keyboard did not return")
            }
            waitUntilStill(keyboard, field, input, in: app)
            XCTAssertTrue(keyboardIsUp(in: app), "the keyboard disappeared before typing the next line")
            assertDraft(draft, in: input)
            input.typeText(line)
            draft += line
            assertDraft(draft, in: input)
        }
        waitUntilStill(keyboard, field, input, in: app)
        XCTAssertTrue(keyboardIsUp(in: app), "the keyboard disappeared after typing the third line")
        assertDraft(draft, in: input)
        let mic = app.buttons["mic"]
        XCTAssertTrue(mic.exists, "the microphone should stay beside a draft\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { composerBounds(in: app).height > 44 + 20 }, "the three-line field did not grow")
        let expanded = waitUntilStill(field, attach, send, mic, in: app)
        XCTAssertEqual(input.value as? String, "你好\n二\n三")
        XCTAssertEqual(sent.count, 0, "editing the three-line draft sent a message")
        XCTAssertGreaterThan(expanded.height, 44 + 20, "the field should grow with the text")
        assertInside(attach, expanded)
        assertInside(send, expanded)
        XCTAssertEqual(attach.frame.maxY, expanded.maxY, accuracy: 2, "the attach button should stay at the bottom")
        XCTAssertEqual(send.frame.maxY, expanded.maxY, accuracy: 2, "the send button should stay at the bottom")
        assertInside(mic, expanded)
        XCTAssertLessThanOrEqual(mic.frame.maxX, send.frame.minX + 1, "the microphone should be on the send button's leading side")

        // Blank again: the microphone takes the send button's place, inside the field at its trailing edge.
        clear(input)
        assertDraft("", in: input)
        XCTAssertTrue(send.waitForNonExistence(timeout: patience), "the send button stayed after the field was cleared")
        XCTAssertTrue(mic.waitForExistence(timeout: patience), "no microphone in the blank field\n\(app.debugDescription)")
        let cleared = waitUntilStill(field, attach, mic, in: app)
        XCTAssertEqual(cleared.height, 44, accuracy: 1)
        assertInside(mic, field.frame)
        assertInside(mic, cleared)
        XCTAssertGreaterThan(mic.frame.midX, input.frame.midX, "the microphone should be at the trailing edge")
        XCTAssertEqual(mic.label, "点按或按住说话")
        XCTAssertEqual(sent.count, 0, "clearing the draft sent a message")
    }

    /// The blank composer shows the microphone (`mic`) in the send button's place; once text is typed the send button
    /// takes that place and the microphone stays on its leading side, so more can be dictated into the draft; when the
    /// text is deleted the microphone takes the place again. Only presence and place: real speech is tried on the phone.
    /// When `ALFRED_SHOTS` names a directory, it saves `composer-mic.png` and `composer-send.png`. It needs no model.
    @MainActor
    func testTheMicrophoneStaysBesideTheSendButtonOnceTextIsTyped() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launchArguments.append("-AlfredTestComposerLayout")
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        let field = app.descendants(matching: .any).matching(identifier: "composer.field").firstMatch
        let mic = app.buttons["mic"]
        let send = app.buttons["发送"]
        XCTAssertTrue(mic.waitForExistence(timeout: patience), "no microphone in the blank composer\n\(app.debugDescription)")
        XCTAssertFalse(send.exists)
        let input = composer(in: app)
        let keyboard = app.keyboards.firstMatch
        input.tap()
        XCTAssertTrue(wait(timeout: patience) { keyboardIsUp(in: app) }, "the keyboard did not appear")
        let blank = waitUntilStill(keyboard, field, mic, in: app)
        XCTAssertEqual(blank.height, 44, accuracy: 1)
        assertInside(mic, blank)
        XCTAssertTrue(keyboardIsUp(in: app))
        assertDraft("", in: input)
        XCTAssertFalse(send.exists)
        snapshot("composer-mic")
        let keyboardTop = keyboard.frame.minY
        let micPlace = mic.frame

        input.typeText("你好")
        assertDraft("你好", in: input)
        XCTAssertTrue(send.waitForExistence(timeout: patience), "no send button after typing\n\(app.debugDescription)")
        XCTAssertTrue(mic.exists, "the microphone went once text was typed\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { keyboardIsUp(in: app) }, "the keyboard went away while editing")
        let singleLine = waitUntilStill(keyboard, field, send, mic, in: app)
        XCTAssertEqual(singleLine.height, 44, accuracy: 1)
        XCTAssertTrue(keyboardIsUp(in: app))
        XCTAssertEqual(keyboard.frame.minY, keyboardTop, accuracy: 1, "the keyboard changed position")
        snapshot("composer-send")
        assertInside(mic, field.frame)
        assertInside(send, field.frame)
        assertInside(mic, singleLine)
        assertInside(send, singleLine)
        XCTAssertLessThanOrEqual(mic.frame.maxX, send.frame.minX + 1, "the microphone should be on the send button's leading side")
        XCTAssertEqual(mic.frame.midY, send.frame.midY, accuracy: 1, "the microphone and the send button should share the row")
        XCTAssertEqual(mic.label, "点按或按住说话")
        XCTAssertEqual(send.frame.midX, micPlace.midX, accuracy: 1, "the send button should take the microphone's place")
        XCTAssertEqual(send.frame.midY, micPlace.midY, accuracy: 1, "the send button should take the microphone's place")

        clear(input)
        assertDraft("", in: input)
        XCTAssertTrue(mic.waitForExistence(timeout: patience), "the microphone did not come back once the text was deleted")
        XCTAssertFalse(send.exists)
    }

    @MainActor
    private func assertDraft(_ expected: String, in input: XCUIElement, line: UInt = #line) {
        XCTAssertTrue(wait(timeout: patience) {
            let value = input.value as? String ?? ""
            return value == expected || (expected.isEmpty && value == "消息")
        }, "the composer did not hold \(expected.debugDescription)", line: line)
    }

    /// Deletes the text of a text view from its end (`.forwardDelete` types U+F728).
    @MainActor
    private func clear(_ element: XCUIElement) {
        let text = (element.value as? String) ?? ""
        guard !text.isEmpty, text != "消息" else { return }
        element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: text.count))
    }

    @MainActor
    private func composerBounds(in app: XCUIApplication) -> CGRect {
        let frame = app.descendants(matching: .any).matching(identifier: "composer.bounds").element.frame
        let window = app.windows.firstMatch.frame
        XCTAssertTrue(frame.size.width > 0 && frame.size.height > 0 && window.contains(frame), "invalid composer bounds \(frame)")
        return frame
    }

    /// Returns once none of the elements has moved for 0.6 s: the keyboard and the field's growth are animations, and the
    /// elements are read one after the other.
    @MainActor
    @discardableResult
    private func waitUntilStill(_ elements: XCUIElement..., in app: XCUIApplication) -> CGRect {
        func frames() -> [CGRect] {
            [composerBounds(in: app)] + elements.map(\.frame)
        }
        var last = frames()
        var steady = 0
        let deadline = Date().addingTimeInterval(patience)
        while steady < 3, Date() < deadline {
            usleep(200_000)
            let now = frames()
            // Frames are floating point and differ in the last digits between reads.
            let still = zip(now, last).allSatisfy { $0.insetBy(dx: -0.5, dy: -0.5).contains($1) && $1.insetBy(dx: -0.5, dy: -0.5).contains($0) }
            steady = still ? steady + 1 : 0
            last = now
        }
        XCTAssertEqual(steady, 3, "the composer layout did not settle")
        return last[0]
    }

    /// `inner`'s frame is inside `outer`'s, allowing a point for rounding.
    @MainActor
    private func assertInside(_ inner: XCUIElement, _ outer: CGRect, file: StaticString = #filePath, line: UInt = #line) {
        let room = outer.insetBy(dx: -1, dy: -1)
        let frame = inner.frame
        XCTAssertTrue(!frame.isEmpty && room.contains(frame), "\(inner.label) \(frame) is not inside \(outer)", file: file, line: line)
    }

    /// A message with a heading, a list, a quote, inline styles, a table and a line break shows laid out in the owner's
    /// bubble, and Alfred's reply to it in its own, where the reply may hold the same. What the model answers is its own;
    /// the test only waits for it. When `ALFRED_SHOTS` names a directory (pass `TEST_RUNNER_ALFRED_SHOTS`), the screen
    /// with both bubbles is saved there as `chat-markdown.png`; run the test in each appearance for its screenshots.
    @MainActor
    func testMarkdownShowsInBothBubbles() async throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        let known = messageIds(in: app)
        let message = """
        ## 标题
        - 甲
        - 乙

        > 引用

        `代码` 和 [链接](https://example.com)

        | 列 | 值 |
        |---|---|
        | a | 1 |

        第一行
        第二行

        请把以上消息原样重复一遍，不要放进代码块。
        """
        send(message, in: app)

        // The stored message is the owner's bubble, one element whose label holds the text without its syntax.
        let sent = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND NOT (identifier IN %@)", known)).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: patience), "the message was not stored\n\(app.debugDescription)")
        XCTAssertTrue(sent.label.contains("甲") && sent.label.contains("乙"), "the list is missing from the bubble: \(sent.label)")
        XCTAssertFalse(sent.label.contains("- 甲"), "the list shows as typed: \(sent.label)")
        XCTAssertFalse(sent.label.contains("## "), "the heading shows as typed: \(sent.label)")

        // Alfred's reply is whatever the model wrote; once the run is over both bubbles are on the screen.
        let reply = newReply(known, in: app)
        XCTAssertTrue(reply.waitForExistence(timeout: modelPatience), "Alfred did not answer\n\(app.debugDescription)")
        XCTAssertTrue(app.buttons["停止"].waitForNonExistence(timeout: patience), "the stop button should go once the run ends")
        dismissKeyboard(in: app)
        XCTAssertTrue(sent.exists && reply.exists)

        // Both bubbles do not fit: put the owner's just below the avatar, which hangs over the top of the list, so the
        // reply shows under it.
        let avatar = app.descendants(matching: .any).matching(identifier: "chat.header.avatar").firstMatch
        // The list lays itself out again as the keyboard goes: measure after that.
        sleep(1)
        for _ in 0..<4 where sent.exists {
            let offset = avatar.frame.maxY + 8 - sent.frame.minY
            if abs(offset) < 12 { break }
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            // Slowly, and held at the end, so that the list follows the finger and does not carry on.
            from.press(forDuration: 0.1, thenDragTo: from.withOffset(CGVector(dx: 0, dy: offset)), withVelocity: .slow, thenHoldForDuration: 0.5)
            sleep(1)
        }
        snapshot("chat-markdown")
    }

    /// Puts the keyboard away: the message list dismisses it when it is dragged down into it.
    @MainActor
    private func dismissKeyboard(in app: XCUIApplication) {
        guard keyboardIsUp(in: app) else { return }
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98))
        top.press(forDuration: 0.1, thenDragTo: bottom)
        XCTAssertTrue(wait(timeout: patience) { !keyboardIsUp(in: app) }, "the keyboard stayed up")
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

    /// Saves a screenshot of the screen when `ALFRED_SHOTS` names a directory.
    @MainActor
    private func snapshot(_ name: String) {
        guard let directory = ProcessInfo.processInfo.environment["ALFRED_SHOTS"], !directory.isEmpty else { return }
        let folder = URL(fileURLWithPath: directory, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: folder.appending(path: name + ".png"))
    }

    /// Sends a message to Alfred as the paired device, without the app: the device token in `pairing` is the
    /// app's own.
    private static func sendFromOutside(_ text: String, pairing: String) async throws -> Int? {
        let open = try XCTUnwrap(pairing.firstIndex(of: "{"))
        let close = try XCTUnwrap(pairing.lastIndex(of: "}"))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(pairing[open...close].utf8)) as? [String: Any])
        let server = try XCTUnwrap(object["server"] as? String)
        let access = try XCTUnwrap(object["access"] as? [String: String])
        let device = try XCTUnwrap(object["device"] as? [String: String])
        var request = URLRequest(url: try XCTUnwrap(URL(string: server + "/api/commands")))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(access["clientId"], forHTTPHeaderField: "CF-Access-Client-Id")
        request.setValue(access["clientSecret"], forHTTPHeaderField: "CF-Access-Client-Secret")
        request.setValue("Bearer " + (device["token"] ?? ""), forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "type": "message.send", "clientId": "uitest-" + UUID().uuidString.lowercased(), "text": text,
        ])
        let (_, response) = try await URLSession.shared.data(for: request)
        return (response as? HTTPURLResponse)?.statusCode
    }

    /// With the Pinyin keyboard, a candidate picked from the candidate bar commits the marked text. Sending right
    /// after that must leave the composer empty: the text view used to take the sent text back. It needs no model
    /// (`/new` is answered by Alfred).
    @MainActor
    func testSendingAfterPickingACandidateClearsTheComposer() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN", "-AppleKeyboards", "(zh_Hans-Pinyin)"]
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        // The slash is committed at once; the letters after it are marked text until a candidate is picked.
        let field = composer(in: app)
        field.tap()
        field.typeText("/")
        for letter in ["n", "e", "w"] { app.keys[letter].tap() }
        let candidate = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'new'")).matching(NSPredicate(format: "elementType != %d", XCUIElement.ElementType.textView.rawValue)).firstMatch
        XCTAssertTrue(candidate.waitForExistence(timeout: patience), "no candidate new in the candidate bar\n\(app.debugDescription)")
        candidate.tap()

        let known = messageIds(in: app)
        app.buttons["发送"].tap()
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND NOT (identifier IN %@) AND label == '/new'", known)).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: patience), "the message was not sent\n\(app.debugDescription)")

        // The input method commits asynchronously, so look a while.
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            let now = (field.value as? String) ?? ""
            XCTAssertTrue(now.isEmpty || now == "消息", "the composer holds \"\(now)\" after the send")
            usleep(250_000)
        }
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard went away after the send")
    }

    /// A hardware keyboard's Return sends what is typed, empties the composer, and with nothing to send does nothing.
    /// It needs no model (`/status` is answered by Alfred). Only `typeKey("\n", ...)` reaches the app's key commands:
    /// `typeKey("\r", ...)` and `typeKey(.return, ...)` are typed as the Return key and the app sees no press.
    @MainActor
    func testHardwareReturnSendsTheMessage() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        let field = composer(in: app)
        focusEmptyComposer(field, in: app)
        // A marker no earlier message has: rows the keyboard uncovers must not count as sent now.
        let marker = "/status " + UUID().uuidString.prefix(6).lowercased()
        let sentMessages = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND label == %@", marker))
        field.typeText(marker)
        assertDraft(marker, in: field)
        XCTAssertEqual(sentMessages.count, 0, "the message was sent before Return")
        XCTAssertTrue(keyboardIsUp(in: app), "the keyboard disappeared before Return")
        field.typeKey("\n", modifierFlags: [])
        let sent = sentMessages.firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: patience), "Return did not send the message\n\(app.debugDescription)")
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            let now = field.value as? String ?? ""
            XCTAssertTrue(now.isEmpty || now == "消息", "the composer holds \"\(now)\" after the send")
            usleep(250_000)
        }

        // Nothing to send: Return sends nothing and adds no line break. A hardware key hides the software keyboard,
        // so the field is tapped to be the target of the next one.
        focusEmptyComposer(field, in: app)
        XCTAssertEqual(sentMessages.count, 1, "Return should send exactly one message")
        field.typeKey("\n", modifierFlags: [])
        sleep(2)
        XCTAssertEqual(sentMessages.count, 1, "Return with an empty composer sent something")
        let after = field.value as? String ?? ""
        XCTAssertTrue(after.isEmpty || after == "消息", "Return with an empty composer left \"\(after)\"")
    }

    /// Shift-Return breaks the line and sends nothing.
    @MainActor
    func testHardwareShiftReturnBreaksTheLine() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(composer(in: app).waitForExistence(timeout: patience), "the chat did not appear\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        let field = composer(in: app)
        focusEmptyComposer(field, in: app)
        let marker = "/status " + UUID().uuidString.prefix(6).lowercased()
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND label CONTAINS %@", marker))
        field.typeText(marker)
        assertDraft(marker, in: field)
        XCTAssertEqual(sent.count, 0, "the message was sent before Shift-Return")
        XCTAssertTrue(keyboardIsUp(in: app), "the keyboard disappeared before Shift-Return")
        field.typeKey("\n", modifierFlags: .shift)
        sleep(1)
        let text = field.value as? String ?? ""
        XCTAssertEqual(text, marker + "\n", "Shift-Return did not break the line: \"\(text)\"")
        sleep(2)
        XCTAssertEqual(sent.count, 0, "Shift-Return sent the message")
    }

    @MainActor
    private func focusEmptyComposer(_ field: XCUIElement, in app: XCUIApplication) {
        XCTAssertTrue(wait(timeout: patience) { field.exists && field.isEnabled && field.isHittable }, "the composer was not ready")
        field.tap()
        waitForEditingKeyboard(at: field, in: app, timeout: patience)
        assertDraft("", in: field)
        XCTAssertTrue(field.isEnabled && keyboardIsUp(in: app), "the composer was not ready for keyboard input")
    }

    /// A pairing whose device token the server does not know leaves the app on the pairing screen, with the reason.
    @MainActor
    func testARefusedDeviceStaysOnThePairingScreen() throws {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts and pass its pairing to run this test")
        }
        let token = try XCTUnwrap(pairing.range(of: #""token":"[^"]+""#, options: .regularExpression))
        let refused = pairing.replacingCharacters(in: token, with: #""token":"NOT-A-DEVICE-TOKEN""#)

        let app = alfredApp()
        app.launch()
        unpairIfPaired(app)

        pastePairing(refused, in: app, patience: patience)
        let reason = app.staticTexts["pairing.error"]
        XCTAssertTrue(reason.waitForExistence(timeout: patience), "no reason on the pairing screen\n\(app.debugDescription)")
        XCTAssertTrue(reason.label.contains("拒绝"), reason.label)
        XCTAssertFalse(app.tabBars.buttons["对话"].exists)
        XCTAssertTrue(app.buttons["粘贴配对信息"].exists)
    }

    @MainActor
    private func composer(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "composer").firstMatch
    }

    @MainActor
    private func send(_ text: String, in app: XCUIApplication) {
        let field = composer(in: app)
        field.tap()
        field.typeText(text)
        app.buttons["发送"].tap()
    }

    /// Returns once `value` has stayed the same for a second, which is when the replay of old events is over.
    @MainActor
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

    /// The identifiers of the stored messages on screen: `message.in.<id>` or `message.out.<id>`.
    @MainActor
    private func messageIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.'"))
            .allElementsBoundByIndex.map(\.identifier)
            .filter { $0.hasPrefix("message.in.") || $0.hasPrefix("message.out.") }
    }

    /// A stored message from Alfred that is not among `known`, with text containing `fragment` when there is one.
    @MainActor
    private func newReply(_ known: [String], containing fragment: String? = nil, in app: XCUIApplication) -> XCUIElement {
        let fresh = NSPredicate(format: "identifier BEGINSWITH 'message.out.' AND NOT (identifier IN %@)", known)
        guard let fragment else { return app.descendants(matching: .any).matching(fresh).firstMatch }
        let matching = NSPredicate(format: "label CONTAINS %@", fragment)
        return app.descendants(matching: .any).matching(NSCompoundPredicate(andPredicateWithSubpredicates: [fresh, matching])).firstMatch
    }
}
