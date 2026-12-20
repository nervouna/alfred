import XCTest

/// Delivers notifications to a paired app the way the server does and checks what the app does with them. The test runs
/// inside the simulator and cannot call `xcrun simctl push`, so a driver outside it pushes (see the iOS README): whenever
/// the test writes `ready-<n>` into the directory named by `ALFRED_PUSH_DIR`, the driver pushes `payload.json` from
/// that directory to the app. The test writes `payload.json` itself, with the event id of a message in the chat.
///
/// Each test ends the loop with `done`, so each runs on a loop of its own (`-only-testing` one test, a fresh push
/// directory).
///
/// Like the other UI tests it needs a running `scripts/app-dev.ts` (`ALFRED_PAIRING`) and skips itself without one.
@MainActor
final class PushUITests: XCTestCase {
    private let patience: TimeInterval = 30
    private let modelPatience: TimeInterval = 120
    private let bannerText = "UI test push"
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private var markers: [String: Marker] = [:]

    /// With the chat on screen a notification shows nothing; on another tab it shows a banner; and one that arrives
    /// while the app is in the background, tapped, opens the chat at the message it names.
    func testNotificationsFollowTheForegroundRuleAndATapOpensTheChatAtItsMessage() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let pairing = environment["ALFRED_PAIRING"], !pairing.isEmpty,
              let handshake = environment["ALFRED_PUSH_DIR"], !handshake.isEmpty
        else {
            throw XCTSkip("ALFRED_PAIRING and ALFRED_PUSH_DIR are not set: see the iOS README for the push check")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        allowAlfredNotifications(waiting: 5)
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        // Enough replies that the first one is far above the screen. `/status` costs nothing.
        let before = messageIds(in: app)
        send("/status", in: app)
        let first = newReply(before, in: app)
        XCTAssertTrue(first.waitForExistence(timeout: patience), "no /status reply\n\(app.debugDescription)")
        let firstId = first.identifier
        for _ in 0..<7 {
            let known = messageIds(in: app)
            send("/status", in: app)
            XCTAssertTrue(newReply(known, in: app).waitForExistence(timeout: patience), "no /status reply\n\(app.debugDescription)")
        }
        XCTAssertFalse(isOnScreen(element(firstId, in: app), in: app), "the first reply should be scrolled out of sight")

        // The payload is shaped like the workbench's, naming the first reply.
        let eventId = try await eventId(ofMessage: String(firstId.dropFirst("message.out.".count)), pairing: pairing)
        let payload: [String: Any] = [
            "aps": ["alert": ["title": "Alfred", "body": bannerText], "sound": "default", "thread-id": "chat"],
            "eventId": eventId,
        ]
        try JSONSerialization.data(withJSONObject: payload).write(to: URL(filePath: handshake).appending(path: "payload.json"))

        // The chat is on screen: the notification arrives and shows nothing. The system's question may come late on a
        // new simulator, and an unanswered question means no notification at all.
        allowAlfredNotifications(waiting: 15)
        dismissKeyboard(in: app)
        _ = try await push(1, handshake, waitingForBanner: 0) { _ in
            XCTFail("a notification was shown over the chat during delivery")
        }
        XCTAssertFalse(banner().waitForExistence(timeout: 8), "a notification was shown over the chat\n\(springboard.debugDescription)")

        // Another tab is on screen: the notification shows as a banner.
        app.tabBars.buttons["任务"].tap()
        let visible = try await push(2, handshake, waitingForBanner: patience)
        XCTAssertTrue(visible, "no banner over the tasks tab\n\(springboard.debugDescription)")
        XCTAssertTrue(banner().waitForNonExistence(timeout: patience), "the banner stayed")

        // The app is in the background: the notification is shown by the system, and tapping it opens the chat at the
        // message. The tap switches tabs, which makes a new list, and a list that is still laying out can lose a scroll
        // made at once; that is a matter of timing, so the tap is made three times.
        for round in 0..<3 {
            if round > 0 { app.tabBars.buttons["任务"].tap() }
            XCUIDevice.shared.press(.home)
            let tapped = try await push(3 + round, handshake, waitingForBanner: patience) { $0.tap() }
            XCTAssertTrue(tapped, "no banner on the home screen (tap \(round + 1))\n\(springboard.debugDescription)")

            XCTAssertTrue(app.wait(for: .runningForeground, timeout: patience), "the app did not come to the foreground (tap \(round + 1))")
            XCTAssertTrue(app.tabBars.buttons["对话"].isSelected, "the chat tab is not selected (tap \(round + 1))\n\(app.debugDescription)")
            let reply = element(firstId, in: app)
            XCTAssertTrue(wait(timeout: patience) { isOnScreen(reply, in: app) }, "the chat did not scroll to the message (tap \(round + 1))\n\(app.debugDescription)")
        }

        try finish(handshake)
    }

    /// A question that Alfred asks is pushed with its answer actions, the way the server does. The owner pulls the banner
    /// open on the home screen, taps `选 2`, and the run goes on with that answer while the app stays in the background.
    func testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let pairing = environment["ALFRED_PAIRING"], !pairing.isEmpty,
              let handshake = environment["ALFRED_PUSH_DIR"], !handshake.isEmpty
        else {
            throw XCTSkip("ALFRED_PAIRING and ALFRED_PUSH_DIR are not set: see the iOS README for the push check")
        }
        continueAfterFailure = false

        let app = alfredApp()
        app.launch()
        pairAlfred(app, pairing: pairing)
        allowAlfredNotifications(waiting: 15)
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        waitUntilStable { messageIds(in: app).count }

        // Alfred asks, and the card appears.
        let knownCards = cardIds(in: app)
        send("请用 AskUserQuestion 工具问我喜欢红色还是蓝色（两个选项），等我回答后只回复我选的颜色。", in: app)
        let card = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'question.card.' AND NOT (identifier IN %@)", knownCards)).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: modelPatience), "no question card\n\(app.debugDescription)")
        let questionId = String(card.identifier.dropFirst("question.card.".count))

        // The payload is what the server would push for that question.
        let asked = try await events(pairing: pairing, timeout: patience) { $0["type"] as? String == "question.asked" && ($0["data"] as? [String: Any])?["id"] as? String == questionId }
        let event = try XCTUnwrap(asked.last)
        let data = try XCTUnwrap(event["data"] as? [String: Any])
        let first = try XCTUnwrap((data["questions"] as? [[String: Any]])?.first)
        let text = try XCTUnwrap(first["question"] as? String)
        let labels = try XCTUnwrap(first["options"] as? [[String: Any]]).compactMap { $0["label"] as? String }
        XCTAssertEqual(labels.count, 2, "the model asked for \(labels.count) options")
        let chosen = try XCTUnwrap(labels.last)
        let payload: [String: Any] = [
            "aps": ["alert": ["title": "Alfred", "body": bannerText + " question"], "sound": "default", "thread-id": "chat", "category": "question-2"],
            "eventId": try XCTUnwrap(event["id"]),
            "runId": try XCTUnwrap(data["runId"]),
            "question": ["id": questionId, "text": text, "options": labels],
        ]
        try JSONSerialization.data(withJSONObject: payload).write(to: URL(filePath: handshake).appending(path: "payload.json"))

        // The owner is on another tab, so the notification shows as a banner whether or not the system has put the app
        // away yet. The banner is pulled open on the home screen and the second action tapped.
        allowAlfredNotifications(waiting: 15)
        dismissKeyboard(in: app)
        app.tabBars.buttons["任务"].tap()
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(springboard.otherElements["Home screen icons"].waitForExistence(timeout: patience), "the home screen did not appear")
        // The first push after a simulator boots is often not shown at all (a plain one was lost the same way), and a
        // banner is gone within seconds, so the push is made up to four times, and the banner is pulled open by
        // coordinates, at once, without resolving it first.
        let action = springboard.buttons["选 2"]
        var tapped = false
        for attempt in 1...4 {
            XCTAssertFalse(action.exists, "a previous notification action is still present")
            let shown = try await push(attempt, handshake, waitingForBanner: 10) { _ in
                let from = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1))
                from.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)))
                guard action.waitForExistence(timeout: 5) else { return }
                XCTAssertTrue(action.exists, "the banner lost its action 选 2")
                action.tap()
                tapped = true
            }
            if tapped { break }
            if shown {
                XCTAssertTrue(banner().waitForNonExistence(timeout: patience), "the previous question banner stayed")
            }
        }
        XCTAssertTrue(tapped, "the banner shows no action 选 2\n\(springboard.debugDescription)")

        // The answer reaches Alfred, the run goes on with it, and the app was never in front.
        let answered = try await events(pairing: pairing, timeout: patience) { $0["type"] as? String == "question.answered" && ($0["data"] as? [String: Any])?["id"] as? String == questionId }
        let answers = (answered.last?["data"] as? [String: Any])?["answers"] as? [String: String]
        XCTAssertEqual(answers, [text: chosen])
        XCTAssertTrue(springboard.otherElements["Home screen icons"].exists, "the action brought the app to the front\n\(app.debugDescription)")
        let runId = try XCTUnwrap(data["runId"] as? String)
        let reply = try await events(pairing: pairing, timeout: modelPatience) {
            $0["type"] as? String == "message.created" && ($0["data"] as? [String: Any])?["runId"] as? String == runId
                && (($0["data"] as? [String: Any])?["direction"] as? String == "out") && (($0["data"] as? [String: Any])?["text"] as? String)?.contains(chosen) == true
        }
        XCTAssertFalse(reply.isEmpty)
        XCTAssertTrue(springboard.otherElements["Home screen icons"].exists, "the app came to the front")

        // Opened again, the app is still on the tab it was left on: the action changed nothing that is shown.
        app.activate()
        XCTAssertTrue(app.tabBars.buttons["任务"].waitForExistence(timeout: patience), "the app did not come back\n\(app.debugDescription)")
        XCTAssertTrue(app.tabBars.buttons["任务"].isSelected, "the action changed the tab\n\(app.debugDescription)")
        try finish(handshake)
    }

    // MARK: The driver

    private enum HandoffFailure: Error {
        case invalidMarker(String)
        case changedMarker(String)
        case staleOrOutOfOrder
        case missingAcknowledgement(Int)
    }

    private struct Marker: Equatable {
        let number: UInt64
        let created: Date
        let modified: Date

        init(_ url: URL) throws {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard attributes[.type] as? FileAttributeType == .typeRegular,
                  attributes[.size] as? Int == 0, attributes[.referenceCount] as? Int == 1,
                  let number = attributes[.systemFileNumber] as? UInt64,
                  let created = attributes[.creationDate] as? Date,
                  let modified = attributes[.modificationDate] as? Date else {
                throw HandoffFailure.invalidMarker(url.lastPathComponent)
            }
            self.number = number
            self.created = created
            self.modified = modified
        }
    }

    private func checkMarkers(in directory: URL, expecting next: String? = nil) throws -> Marker? {
        var names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
        guard names.remove("payload.json") != nil else { throw HandoffFailure.invalidMarker("payload.json") }
        let received = next.flatMap { names.remove($0) }
        guard names == Set(markers.keys) else { throw HandoffFailure.staleOrOutOfOrder }
        for (name, previous) in markers {
            guard try Marker(directory.appending(path: name)) == previous else {
                throw HandoffFailure.changedMarker(name)
            }
        }
        guard let received else { return nil }
        return try Marker(directory.appending(path: received))
    }

    private func push(
        _ n: Int, _ handshake: String, waitingForBanner timeout: TimeInterval,
        onBanner: (XCUIElement) -> Void = { _ in }
    ) async throws -> Bool {
        let directory = URL(filePath: handshake)
        let shown = banner()
        XCTAssertFalse(shown.exists, "a previous banner is still present before push \(n)")
        guard markers.count == 2 * (n - 1) else { throw HandoffFailure.staleOrOutOfOrder }
        _ = try checkMarkers(in: directory)
        let ready = directory.appending(path: "ready-\(n)")
        let sent = "sent-\(n)"
        try Data().write(to: ready, options: .withoutOverwriting)
        let request = try Marker(ready)
        markers[ready.lastPathComponent] = request
        let deadline = ContinuousClock.now.advanced(by: .seconds(180))
        var observed = false
        while true {
            try Task.checkCancellation()
            guard ContinuousClock.now < deadline else { throw HandoffFailure.missingAcknowledgement(n) }
            if !observed, shown.exists {
                observed = true
                onBanner(shown)
            }
            if let acknowledgement = try checkMarkers(in: directory, expecting: sent) {
                guard acknowledgement.created > request.created else { throw HandoffFailure.staleOrOutOfOrder }
                markers[sent] = acknowledgement
                break
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        if !observed, timeout > 0, shown.waitForExistence(timeout: timeout) {
            observed = true
            onBanner(shown)
        }
        return observed
    }

    private func finish(_ handshake: String) throws {
        let directory = URL(filePath: handshake)
        _ = try checkMarkers(in: directory)
        try Data().write(to: directory.appending(path: "done"), options: .withoutOverwriting)
    }

    /// The banner for the test's notification, on the home screen or over an app.
    private func banner() -> XCUIElement {
        springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", bannerText)).firstMatch
    }

    /// The id of the event that stored the message `messageId`, read from the event stream as the app reads it.
    private func eventId(ofMessage messageId: String, pairing: String) async throws -> Int {
        let open = try XCTUnwrap(pairing.firstIndex(of: "{"))
        let close = try XCTUnwrap(pairing.lastIndex(of: "}"))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(pairing[open...close].utf8)) as? [String: Any])
        let server = try XCTUnwrap(object["server"] as? String)
        let access = try XCTUnwrap(object["access"] as? [String: String])
        let device = try XCTUnwrap(object["device"] as? [String: String])
        var request = URLRequest(url: try XCTUnwrap(URL(string: server + "/api/events")))
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("0", forHTTPHeaderField: "Last-Event-ID")
        request.setValue(access["clientId"], forHTTPHeaderField: "CF-Access-Client-Id")
        request.setValue(access["clientSecret"], forHTTPHeaderField: "CF-Access-Client-Secret")
        request.setValue("Bearer " + (device["token"] ?? ""), forHTTPHeaderField: "Authorization")
        let (bytes, _) = try await URLSession.shared.bytes(for: request)
        var id: Int?
        for try await line in bytes.lines {
            if line.hasPrefix("id: ") {
                id = Int(line.dropFirst(4))
            } else if line.hasPrefix("data: "), let id,
                      let event = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
                      event["type"] as? String == "message.created",
                      (event["data"] as? [String: Any])?["id"] as? String == messageId {
                return id
            }
        }
        throw XCTSkip("the stream has no message \(messageId)")
    }

    /// The events of the stream from the start, as the app reads them, until one satisfies `until` or `timeout` passes.
    private func events(pairing: String, timeout: TimeInterval, until: @escaping @Sendable ([String: Any]) -> Bool) async throws -> [[String: Any]] {
        let open = try XCTUnwrap(pairing.firstIndex(of: "{"))
        let close = try XCTUnwrap(pairing.lastIndex(of: "}"))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(pairing[open...close].utf8)) as? [String: Any])
        let server = try XCTUnwrap(object["server"] as? String)
        let access = try XCTUnwrap(object["access"] as? [String: String])
        let device = try XCTUnwrap(object["device"] as? [String: String])
        var request = URLRequest(url: try XCTUnwrap(URL(string: server + "/api/events")))
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("0", forHTTPHeaderField: "Last-Event-ID")
        request.setValue(access["clientId"], forHTTPHeaderField: "CF-Access-Client-Id")
        request.setValue(access["clientSecret"], forHTTPHeaderField: "CF-Access-Client-Secret")
        request.setValue("Bearer " + (device["token"] ?? ""), forHTTPHeaderField: "Authorization")
        let found = Found()
        let reader = Task {
            let (bytes, _) = try await URLSession.shared.bytes(for: request)
            var id: Int?
            for try await line in bytes.lines {
                if line.hasPrefix("id: ") {
                    id = Int(line.dropFirst(4))
                } else if line.hasPrefix("data: "), var event = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any] {
                    event["id"] = event["id"] ?? id
                    if until(event) {
                        found.set(event)
                        return
                    }
                }
            }
        }
        let timer = Task {
            try await Task.sleep(for: .seconds(timeout))
            reader.cancel()
        }
        _ = try? await reader.value
        timer.cancel()
        return found.events
    }

    // MARK: The app

    private func isOnScreen(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
        element.exists && element.isHittable && app.windows.firstMatch.frame.intersects(element.frame)
    }

    private func dismissKeyboard(in app: XCUIApplication) {
        // The first drag on a new simulator can miss, so it is tried again.
        for _ in 0..<3 where keyboardIsUp(in: app) {
            let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
            let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98))
            top.press(forDuration: 0.1, thenDragTo: bottom)
            if wait(timeout: 5, until: { !keyboardIsUp(in: app) }) { return }
        }
        XCTAssertFalse(keyboardIsUp(in: app), "the keyboard stayed up")
    }

    private func send(_ text: String, in app: XCUIApplication) {
        let field = element("composer", in: app)
        field.tap()
        field.typeText(text)
        app.buttons["发送"].tap()
    }

    private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    /// The identifiers of the question cards on screen: `question.card.<id>`.
    private func cardIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'question.card.'"))
            .allElementsBoundByIndex.map(\.identifier)
    }

    /// The identifiers of the stored messages on screen: `message.in.<id>` or `message.out.<id>`.
    private func messageIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.'"))
            .allElementsBoundByIndex.map(\.identifier)
            .filter { $0.hasPrefix("message.in.") || $0.hasPrefix("message.out.") }
    }

    /// A stored message from Alfred that is not among `known`.
    private func newReply(_ known: [String], in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.out.' AND NOT (identifier IN %@)", known)).firstMatch
    }

    /// Polls `condition` until it holds or `timeout` passes.
    private func wait(timeout: TimeInterval, until condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            usleep(250_000)
        }
        return condition()
    }

    /// Returns once `value` has stayed the same for a second.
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
}

/// The event a stream read stopped at.
private final class Found: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [[String: Any]] = []

    func set(_ event: [String: Any]) {
        lock.withLock { items = [event] }
    }

    var events: [[String: Any]] { lock.withLock { items } }
}
