import XCTest

/// Pairs the app with a running `node scripts/app-dev.ts --seed-documents` and annotates the seeded Markdown report: it
/// selects a word and comments on it, comments on the whole document, and finds both drafts again after the app is
/// launched anew. The second test has Alfred write and deliver a note, annotates it, submits the batch, follows the
/// revision to its end, reads the replies and undoes the revision; it runs the model on haiku. The pairing comes from the environment variable `ALFRED_PAIRING` (pass `TEST_RUNNER_ALFRED_PAIRING` to
/// xcodebuild); without it the tests skip themselves. The first test runs no model; the second one costs a few cents.
///
/// When `ALFRED_SHOTS` names a directory (pass `TEST_RUNNER_ALFRED_SHOTS`), the tests save screenshots of the screens
/// they pass through there.
final class AnnotationsUITests: XCTestCase {
    private let patience: TimeInterval = 30
    private let modelPatience: TimeInterval = 180

    private let reportTitle = "咖啡市场周报"
    /// The paragraph of the report's current version that the tests select a word in.
    private let paragraph = "本周豆价小幅上涨，进口量明显下降。"
    private let selectedComment = "这句话请写得更具体"
    private let editedComment = "这句话请写得更具体，加上数字"
    private let wholeComment = "整篇报告的语气再正式一些"

    @MainActor
    func testDraftsSurviveARelaunchAndCanBeDeleted() throws {
        let app = try launchPaired()
        openTab("文档", in: app)
        try documentRow(titled: reportTitle, in: app).tap()
        let text = app.staticTexts[paragraph]
        XCTAssertTrue(text.waitForExistence(timeout: patience), "the report did not open\n\(app.debugDescription)")
        XCTAssertEqual(annotationCount(in: app), "0", "a new stack has no annotations")
        XCTAssertFalse(element("annotation.submit", in: app).exists, "nothing to submit yet")

        // Select a word of the paragraph: a double tap selects the word and shows the edit menu, where 批注 sits with the system's actions.
        text.doubleTap()
        let annotate = editMenuItem("批注", in: app)
        XCTAssertTrue(annotate.waitForExistence(timeout: patience), "no 批注 in the edit menu\n\(app.debugDescription)")
        snapshot("1-selection-menu", app)
        annotate.tap()

        // The sheet quotes the selected word. Write the comment and keep it as a draft.
        let quote = element("annotation.sheet.quote", in: app)
        XCTAssertTrue(quote.waitForExistence(timeout: patience), "the comment sheet did not open\n\(app.debugDescription)")
        let selected = quote.label
        XCTAssertFalse(selected.isEmpty, "the sheet does not quote the selection")
        XCTAssertTrue(paragraph.contains(selected), "the quote '\(selected)' is not in the paragraph")
        XCTAssertFalse(element("annotation.sheet.save", in: app).isEnabled, "an empty comment cannot be saved")
        write(selectedComment, in: app)
        snapshot("2-comment-sheet", app)
        element("annotation.sheet.save", in: app).tap()
        XCTAssertTrue(element("annotation.sheet.save", in: app).waitForNonExistence(timeout: patience), "the sheet stayed open")

        // The passage is highlighted as a draft, and the count on the toolbar is 1.
        let highlight = element("annotation.highlight.", in: app, prefix: true)
        XCTAssertTrue(highlight.waitForExistence(timeout: patience), "no highlight over the passage\n\(app.debugDescription)")
        XCTAssertEqual(highlight.label, "草稿")
        XCTAssertEqual(highlight.value as? String, selected)

        // A tap on the highlight opens its card, which says what the draft is; the draft can be edited there.
        highlight.tap()
        let cardComment = element("annotation.card.comment", in: app)
        XCTAssertTrue(cardComment.waitForExistence(timeout: patience), "the highlight did not open its card\n\(app.debugDescription)")
        XCTAssertEqual(cardComment.label, selectedComment)
        XCTAssertEqual(element("annotation.card.quote", in: app).label, selected)
        element("annotation.edit", in: app).tap()
        let field = element("annotation.sheet.comment", in: app)
        XCTAssertTrue(field.waitForExistence(timeout: patience), "the draft did not open for editing\n\(app.debugDescription)")
        XCTAssertEqual(field.value as? String, selectedComment, "the editor starts with the draft's comment")
        app.typeText("，加上数字")
        element("annotation.sheet.save", in: app).tap()
        XCTAssertTrue(wait(timeout: patience) { element("annotation.card.comment", in: app).label == editedComment }, "the card does not show the edited comment\n\(app.debugDescription)")
        snapshot("2b-card", app)
        element("annotation.card.done", in: app).tap()
        XCTAssertTrue(element("annotation.card.comment", in: app).waitForNonExistence(timeout: patience), "the card stayed open")
        XCTAssertTrue(wait(timeout: patience) { annotationCount(in: app) == "1" }, "the count is \(annotationCount(in: app))")
        XCTAssertEqual(element("annotation.submit", in: app).label, "提交 1 条批注")

        // A comment on the whole document.
        element("document.annotateWhole", in: app).tap()
        XCTAssertTrue(element("annotation.sheet.comment", in: app).waitForExistence(timeout: patience), "the sheet did not open\n\(app.debugDescription)")
        XCTAssertFalse(element("annotation.sheet.quote", in: app).exists, "a comment on the whole document quotes nothing")
        write(wholeComment, in: app)
        element("annotation.sheet.save", in: app).tap()
        XCTAssertTrue(element("annotation.sheet.save", in: app).waitForNonExistence(timeout: patience))
        XCTAssertTrue(wait(timeout: patience) { annotationCount(in: app) == "2" }, "the count is \(annotationCount(in: app))")
        XCTAssertEqual(element("annotation.submit", in: app).label, "提交 2 条批注")
        snapshot("3-drafts", app)

        // The drafts are on the phone: they are still there after the app is launched anew.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.tabBars.buttons["文档"].waitForExistence(timeout: patience), "the app did not come back paired\n\(app.debugDescription)")
        openTab("文档", in: app)
        try documentRow(titled: reportTitle, in: app).tap()
        XCTAssertTrue(app.staticTexts[paragraph].waitForExistence(timeout: patience), "the report did not open again\n\(app.debugDescription)")
        XCTAssertTrue(wait(timeout: patience) { annotationCount(in: app) == "2" }, "the drafts did not survive the relaunch: \(annotationCount(in: app))")
        XCTAssertTrue(element("annotation.highlight.", in: app, prefix: true).waitForExistence(timeout: patience), "the passage is not highlighted again")

        element("document.annotations", in: app).tap()
        let drafts = rows("annotation.row.drafts.", in: app)
        XCTAssertTrue(wait(timeout: patience) { drafts.count == 2 }, "the list holds \(drafts.count) drafts\n\(app.debugDescription)")
        XCTAssertTrue(element("annotation.section.drafts", in: app).exists)
        snapshot("4-list", app)
        XCTAssertTrue(app.staticTexts[editedComment].exists && app.staticTexts[wholeComment].exists, "the drafts lack their comments\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts[selected].exists, "the draft on the passage does not quote it")

        // Delete the comment on the whole document; the other one stays.
        let delete = drafts.containing(NSPredicate(format: "label == %@", wholeComment)).firstMatch.buttons["删除"]
        XCTAssertTrue(delete.waitForExistence(timeout: patience), "no 删除 on the draft\n\(app.debugDescription)")
        delete.tap()
        XCTAssertTrue(wait(timeout: patience) { rows("annotation.row.drafts.", in: app).count == 1 }, "the draft was not deleted")
        XCTAssertFalse(app.staticTexts[wholeComment].exists)
        XCTAssertTrue(app.staticTexts[editedComment].exists)
        element("annotation.list.done", in: app).tap()
        XCTAssertTrue(wait(timeout: patience) { annotationCount(in: app) == "1" }, "the count is \(annotationCount(in: app))")
        XCTAssertEqual(element("annotation.submit", in: app).label, "提交 1 条批注")
    }


    @MainActor
    func testAnnotatingANoteGetsRepliesAndTheRevisionCanBeUndone() throws {
        let app = try launchPaired(measureComposer: true)
        // A note of its own, so a stack that already has documents does not disturb the test. Alfred delivers it in a chat run
        // on haiku, so the revision run of the document runs on haiku too.
        let tag = String(Int(Date().timeIntervalSince1970) % 100_000)
        let path = "notes/fruit-\(tag).md"
        let first = "苹果很甜。"
        let request = "用 Write 在 \(path) 里写下这份 Markdown：第一行是 # 水果清单 \(tag)，空一行，下一行是 \(first)，再空一行，最后一行是 香蕉很软。 写好后用 deliver 把它发给我，然后只回复“发了”"
        let beforeAsk = settledMessageIds(in: app)
        try send(request, after: beforeAsk, in: app)
        XCTAssertTrue(newReply(beforeAsk, containing: "发了", in: app).waitForExistence(timeout: modelPatience), "no new delivery reply from Alfred")
        let chips = app.descendants(matching: .any).matching(identifier: "file.chip.\(path)")
        XCTAssertTrue(chips.firstMatch.waitForExistence(timeout: patience), "no file chip for the requested note")
        let chip = try XCTUnwrap(chips.allElementsBoundByIndex.last)
        chip.tap()

        // Annotate a word of the first line and the whole document.
        let line = app.staticTexts[first]
        XCTAssertTrue(line.waitForExistence(timeout: patience), "the note did not open\n\(app.debugDescription)")
        line.doubleTap()
        let annotate = editMenuItem("批注", in: app)
        XCTAssertTrue(annotate.waitForExistence(timeout: patience), "no 批注 in the edit menu\n\(app.debugDescription)")
        annotate.tap()
        XCTAssertTrue(element("annotation.sheet.quote", in: app).waitForExistence(timeout: patience), "the comment sheet did not open\n\(app.debugDescription)")
        write("把这句改成英文", in: app)
        element("annotation.sheet.save", in: app).tap()
        XCTAssertTrue(element("annotation.sheet.save", in: app).waitForNonExistence(timeout: patience))
        element("document.annotateWhole", in: app).tap()
        XCTAssertTrue(element("annotation.sheet.comment", in: app).waitForExistence(timeout: patience))
        write("在文末加一行：完", in: app)
        element("annotation.sheet.save", in: app).tap()
        XCTAssertTrue(element("annotation.sheet.save", in: app).waitForNonExistence(timeout: patience))
        let submit = element("annotation.submit", in: app)
        XCTAssertTrue(wait(timeout: patience) { submit.exists && submit.label == "提交 2 条批注" }, "the submit button does not offer both drafts\n\(app.debugDescription)")
        snapshot("5-drafts-and-submit", app)

        // Submit: the drafts go, the banner shows while Alfred revises, and it goes when the run ends.
        submit.tap()
        let banner = element("revision.banner", in: app)
        XCTAssertTrue(banner.waitForExistence(timeout: patience), "no banner while Alfred revises\n\(app.debugDescription)")
        XCTAssertTrue(["排队修订中", "Alfred 正在修订"].contains(element("revision.banner.title", in: app).label), "the banner says \(element("revision.banner.title", in: app).label)")
        XCTAssertTrue(element("revision.stop", in: app).exists, "the banner has no 停止")
        XCTAssertFalse(submit.exists, "the drafts were submitted, so there is nothing to submit")
        snapshot("6-revision-banner", app)
        XCTAssertTrue(banner.waitForNonExistence(timeout: modelPatience), "the revision never ended\n\(app.debugDescription)")

        // Both annotations show Alfred's reply under 已回复.
        element("document.annotations", in: app).tap()
        let answered = rows("annotation.row.resolved.", in: app)
        XCTAssertTrue(wait(timeout: modelPatience) { answered.count == 2 }, "the list holds \(answered.count) answered annotations\n\(app.debugDescription)")
        XCTAssertTrue(element("annotation.section.resolved", in: app).exists)
        XCTAssertEqual(rows("annotation.card.reply", in: app).count, 2, "each answered annotation shows its reply")
        snapshot("7-replies", app)
        element("annotation.list.done", in: app).tap()

        // The chip opened the version Alfred delivered, which stays on screen under its notice; the revised one is a tap away.
        let latest = element("document.banner.current", in: app)
        XCTAssertTrue(latest.waitForExistence(timeout: patience), "the screen does not say there is a newer version\n\(app.debugDescription)")
        latest.tap()
        XCTAssertTrue(element("document.banner", in: app).waitForNonExistence(timeout: patience), "the current version did not open")

        // The revision made a version, and the menu offers to undo it, behind a confirmation that names the version's time.
        let menu = element("document.menu", in: app)
        XCTAssertTrue(menu.waitForExistence(timeout: patience), "no menu for the revised version\n\(app.debugDescription)")
        menu.tap()
        let undo = element("document.undo", in: app)
        XCTAssertTrue(undo.waitForExistence(timeout: patience), "no 撤销这次修订\n\(app.debugDescription)")
        undo.tap()
        let confirm = app.buttons["撤销修订"]
        XCTAssertTrue(confirm.waitForExistence(timeout: patience), "no confirmation\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH '撤销 ' AND label ENDSWITH '的这次修订？'")).firstMatch.exists, "the confirmation does not name the version's time\n\(app.debugDescription)")
        snapshot("8-undo-confirmation", app)
        confirm.tap()

        // The document is back at a new, undone version, and the batch is under 已退回 with 已撤销.
        XCTAssertTrue(menu.waitForNonExistence(timeout: patience), "the menu still offers an undo after the undo\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts[first].waitForExistence(timeout: patience), "the first line is not back\n\(app.debugDescription)")
        element("document.annotations", in: app).tap()
        let returned = rows("annotation.row.returned.", in: app)
        XCTAssertTrue(wait(timeout: patience) { returned.count == 2 }, "the list holds \(returned.count) returned annotations\n\(app.debugDescription)")
        let reasons = rows("annotation.card.reason", in: app).allElementsBoundByIndex.map(\.label)
        XCTAssertEqual(reasons, ["已撤销", "已撤销"], "each returned annotation says why")
        XCTAssertEqual(rows("annotation.row.resolved.", in: app).count, 0, "an undone revision answers nothing")
        XCTAssertTrue(element("annotation.section.returned", in: app).exists)
        snapshot("9-returned", app)
    }

    // MARK: The screen

    /// The number on the 批注列表 button.
    @MainActor
    private func annotationCount(in app: XCUIApplication) -> String {
        (element("document.annotations", in: app).value as? String) ?? "?"
    }

    /// Types into the comment field of the open sheet.
    @MainActor
    private func write(_ comment: String, in app: XCUIApplication) {
        let field = element("annotation.sheet.comment", in: app)
        XCTAssertTrue(field.waitForExistence(timeout: patience), "no comment field\n\(app.debugDescription)")
        field.tap()
        field.typeText(comment)
    }

    /// An item of the edit menu over a selection.
    @MainActor
    private func editMenuItem(_ title: String, in app: XCUIApplication) -> XCUIElement {
        let kinds = [XCUIElement.ElementType.menuItem, .button].map { String($0.rawValue) }.joined(separator: ", ")
        return app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@ AND elementType IN {\(kinds)}", title)).firstMatch
    }

    /// The rows of the list whose identifier starts with `prefix`.
    @MainActor
    private func rows(_ prefix: String, in app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix))
    }

    /// The row of the document with this title.
    @MainActor
    private func documentRow(titled title: String, in app: XCUIApplication) throws -> XCUIElement {
        let row = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'document.row.' AND label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: patience), "the 文档 tab does not list \(title)\n\(app.debugDescription)")
        return row
    }

    // MARK: Chat

    @MainActor
    private func settledMessageIds(in app: XCUIApplication) -> [String] {
        var previous = messageIds(in: app)
        XCTAssertTrue(staysTrue {
            let current = messageIds(in: app)
            defer { previous = current }
            return current == previous && !app.staticTexts["连接中…"].exists
        }, "the initial conversation did not settle")
        return previous
    }

    @MainActor
    private func send(_ text: String, after known: [String], in app: XCUIApplication) throws {
        let input = element("composer", in: app)
        let field = element("composer.field", in: app)
        let keyboard = app.keyboards.firstMatch
        let buttons = app.buttons.matching(NSPredicate(format: "identifier == 'send'"))
        let button = buttons.firstMatch
        input.tap()
        XCTAssertTrue(settledFrames {
            guard keyboardIsUp(in: app), field.exists else { return nil }
            return [field.frame, keyboard.frame]
        }, "the keyboard and composer did not settle before typing")
        var draft = ""
        var remaining = text[...]
        while !remaining.isEmpty {
            let length = draft.isEmpty ? 1 : 16
            let part = remaining.prefix(length)
            input.typeText(String(part))
            draft.append(contentsOf: part)
            remaining = remaining.dropFirst(length)
            XCTAssertTrue(wait(timeout: patience) { input.value as? String == draft }, "the draft did not match the typed prefix")
            XCTAssertTrue(button.waitForExistence(timeout: patience), "no Send button for the draft")
            let layout = try settledSend(in: app, holding: draft)
            let valid = checkGeometry(layout, editing: true)
            if draft.count == 1 {
                XCTAssertTrue(valid, "invalid geometry after the first character")
            } else if layout.measurement?.contains("expanded") == true {
                XCTAssertTrue(valid, "invalid geometry after the composer grew beyond a single row")
            } else {
                XCTAssertTrue(valid, "invalid geometry while extending the draft without measured row growth")
            }
            XCTAssertTrue(layout.insideHorizontally, "Send left the composer horizontally while typing")
            XCTAssertTrue(layout.insideVertically, "Send left the composer vertically while typing")
        }
        XCTAssertTrue(input.value as? String == text, "the composer did not hold the complete request")

        dismissKeyboard(above: field, in: app)
        XCTAssertTrue(staysTrue { input.value as? String == text }, "the complete draft did not survive keyboard dismissal")
        XCTAssertEqual(buttons.count, 1, "expected one Send button")
        XCTAssertEqual(button.label, "发送", "the Send button has the wrong label")
        XCTAssertTrue(button.wait(for: \.isEnabled, toEqual: true, timeout: patience), "Send stayed disabled")
        let layout = try settledSend(in: app, holding: text)
        let validAfterDismissal = checkGeometry(layout, editing: false)
        XCTAssertTrue(validAfterDismissal, "invalid geometry after keyboard dismissal")
        XCTAssertTrue(layout.insideHorizontally, "Send left the composer horizontally after keyboard dismissal")
        XCTAssertTrue(layout.insideVertically, "Send left the composer vertically after keyboard dismissal")
        XCTAssertTrue(input.value as? String == text, "the draft changed before sending")

        let stored = app.descendants(matching: .any).matching(
            NSPredicate(format: "identifier BEGINSWITH 'message.in.' AND NOT (identifier IN %@) AND label == %@", known, text)
        )
        let origin = app.frame.origin
        let window = app.windows.firstMatch.frame
        XCTAssertTrue(window.contains(layout.button), "the settled Send button is outside the window")
        XCTAssertFalse(keyboardIsUp(in: app), "the keyboard returned before sending")
        let current = try XCTUnwrap(sendLayout(in: app, holding: text), "the complete draft or Send button disappeared")
        let validBeforeTap = checkGeometry(current, editing: false)
        XCTAssertTrue(validBeforeTap, "invalid geometry before tapping Send")
        XCTAssertTrue(sameFrames(layout.frames, current.frames), "the composer moved before sending")
        let center = CGPoint(x: current.button.midX, y: current.button.midY)
        XCTAssertTrue(current.field.contains(center), "the Send button center is outside the composer")
        XCTAssertTrue(window.contains(current.button), "Send is outside the window")
        let offset = CGVector(dx: center.x - origin.x, dy: center.y - origin.y)
        app.coordinate(withNormalizedOffset: .zero).withOffset(offset).tap()
        var count = 0
        XCTAssertTrue(wait(timeout: patience) {
            count = stored.count
            return count > 0
        }, "no newly stored message for the request")
        XCTAssertEqual(count, 1, "the request was stored more than once")
        XCTAssertTrue(staysTrue {
            guard input.exists, !button.exists else { return false }
            let value = input.value as? String ?? ""
            return value.isEmpty || value == "消息"
        }, "the composer did not clear after sending")
    }

    private struct SendLayout {
        let field: CGRect
        let button: CGRect
        let input: CGRect
        let attachment: CGRect?
        let window: CGRect
        let keyboard: CGRect?
        let measurement: String?

        var frames: [CGRect] {
            let all: [CGRect?] = [field, button, input, attachment, window, keyboard]
            return all.compactMap { $0 }
        }
        var insideHorizontally: Bool { (field.minX..<field.maxX).contains(button.midX) }
        var insideVertically: Bool { (field.minY..<field.maxY).contains(button.midY) }
    }

    @MainActor
    private func sendLayout(in app: XCUIApplication, holding draft: String) -> SendLayout? {
        func elements(in view: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] {
            [view] + view.children.flatMap { elements(in: $0) }
        }
        guard let snapshot = try? app.snapshot() else { return nil }
        let tree = elements(in: snapshot)
        guard let window = tree.first(where: { $0.elementType == .window }),
              let composer = tree.first(where: { $0.identifier == "composer.field" }) else { return nil }
        let views = elements(in: composer)
        let buttons = views.filter { $0.elementType == .button && $0.identifier == "send" }
        guard buttons.count == 1, let send = buttons.first, send.isEnabled, send.label == "发送",
              !send.frame.isEmpty, !composer.frame.isEmpty,
              let input = views.first(where: { $0.identifier == "composer" && $0.value as? String == draft }) else { return nil }
        let attachment = views.first { $0.elementType == .button && $0.label == "添加附件" }
        let keyboard = tree.first { $0.elementType == .keyboard && $0.frame.intersects(window.frame) }
        let probe = tree.first { $0.identifier == "annotation.composer.geometry" }
        return SendLayout(field: composer.frame, button: send.frame, input: input.frame, attachment: attachment?.frame,
                          window: window.frame, keyboard: keyboard?.frame, measurement: probe?.value as? String)
    }

    @MainActor
    private func settledSend(in app: XCUIApplication, holding draft: String, line: UInt = #line) throws -> SendLayout {
        var layout: SendLayout?
        let measurementDeadline = Date().addingTimeInterval(5)
        XCTAssertTrue(settledFrames {
            let next = sendLayout(in: app, holding: draft)
            defer { layout = next }
            guard next?.measurement == layout?.measurement else { return nil }
            if Date() < measurementDeadline {
                guard let reading = next?.measurement, !reading.contains("missing-"), !reading.contains("empty-") else { return nil }
            }
            return next?.frames
        }, "the composer and enabled Send button did not settle with the expected draft", line: line)
        return try XCTUnwrap(layout)
    }

    @MainActor
    private func checkGeometry(_ layout: SendLayout, editing: Bool) -> Bool {
        let previous = continueAfterFailure
        continueAfterFailure = true
        defer { continueAfterFailure = previous }
        var valid = true
        func check(_ condition: Bool) -> Bool {
            if !condition { valid = false }
            return condition
        }

        let above = layout.button.midY < layout.field.minY
        let below = layout.button.midY >= layout.field.maxY
        XCTAssertTrue(check(!above), "accessibility places Send above the composer")
        XCTAssertTrue(check(!below), "accessibility places Send below the composer")
        XCTAssertTrue(check(layout.insideHorizontally), "accessibility places Send beyond the side of the composer")
        XCTAssertTrue(check(layout.window.contains(layout.button)), "Send extends outside the window")
        XCTAssertTrue(check((layout.keyboard != nil) == editing), "unexpected keyboard visibility")
        if let keyboard = layout.keyboard {
            XCTAssertTrue(check(!keyboard.intersects(layout.button)), "the keyboard covers Send")
        }
        let inputCenter = CGPoint(x: layout.input.midX, y: layout.input.midY)
        XCTAssertTrue(check(layout.field.contains(inputCenter)), "accessibility places the input outside the composer")
        if let attachment = layout.attachment {
            XCTAssertTrue(check(abs(attachment.maxY - layout.field.maxY) <= 2), "the attachment is off the composer bottom")
            XCTAssertTrue(check(abs(layout.button.maxY - attachment.maxY) <= 2), "Send and the attachment are not aligned")
        } else {
            XCTFail("missing accessibility frame for the attachment")
            valid = false
        }

        guard let measurement = layout.measurement else {
            XCTFail("the SwiftUI geometry probe was not available")
            return false
        }
        let positions = Set(measurement.split(separator: " "))
        XCTAssertTrue(check(!positions.contains("missing-field")), "no SwiftUI composer frame")
        XCTAssertTrue(check(!positions.contains("empty-field")), "empty SwiftUI composer frame")
        XCTAssertTrue(check(!positions.contains("missing-send")), "no SwiftUI Send frame")
        XCTAssertTrue(check(!positions.contains("empty-send")), "empty SwiftUI Send frame")
        guard positions.contains("measured") else {
            if valid { XCTFail("incomplete SwiftUI composer measurement") }
            return false
        }
        XCTAssertTrue(check(!positions.contains("above")), "SwiftUI places Send above the composer")
        XCTAssertTrue(check(!positions.contains("below")), "SwiftUI places Send below the composer")
        XCTAssertTrue(check(!positions.contains("side")), "SwiftUI places Send beyond the side of the composer")
        XCTAssertTrue(check(!positions.contains("outsideBar")), "SwiftUI places Send outside the bottom bar")
        XCTAssertTrue(check(!positions.contains("attachment")), "SwiftUI places the attachment off the composer bottom")
        XCTAssertTrue(check(!positions.contains("row")), "SwiftUI does not align Send with the attachment")
        XCTAssertTrue(check(!positions.contains("input")), "SwiftUI places the input outside the composer")
        let agrees = positions.contains("above") == above && positions.contains("below") == below
        XCTAssertTrue(check(agrees), "SwiftUI and accessibility disagree on the vertical position of Send")
        if !valid {
            XCTAssertTrue(!positions.contains("missing-bar"), "no bottom bar measurement for the invalid layout")
            XCTAssertTrue(!positions.contains("empty-bar"), "empty bottom bar in the invalid layout")
            XCTAssertTrue(!positions.contains("missing-attachment"), "no attachment measurement for the invalid layout")
            XCTAssertTrue(!positions.contains("empty-attachment"), "empty attachment in the invalid layout")
            XCTAssertTrue(!positions.contains("missing-input"), "no input measurement for the invalid layout")
            XCTAssertTrue(!positions.contains("empty-input"), "empty input in the invalid layout")
        }
        return valid
    }

    @MainActor
    private func dismissKeyboard(above field: XCUIElement, in app: XCUIApplication) {
        let avatar = element("chat.header.avatar", in: app)
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98))
        for _ in 0..<3 where keyboardIsUp(in: app) {
            let upper = avatar.frame.maxY
            let lower = min(field.frame.minY, app.keyboards.firstMatch.frame.minY)
            XCTAssertLessThan(upper, lower, "no visible message area above the draft")
            let offset = (upper + lower) / 2 - app.frame.minY
            let start = top.withOffset(CGVector(dx: 0, dy: offset))
            start.press(forDuration: 0.1, thenDragTo: bottom)
            if wait(timeout: 5, until: { !keyboardIsUp(in: app) }) { return }
        }
        XCTAssertFalse(keyboardIsUp(in: app), "the keyboard stayed up after dragging the message list")
    }

    @MainActor
    private func settledFrames(_ sample: () -> [CGRect]?) -> Bool {
        var previous: [CGRect]?
        return staysTrue {
            let current = sample()
            defer { previous = current }
            guard let current, let last = previous else { return false }
            return sameFrames(current, last)
        }
    }

    private func sameFrames(_ current: [CGRect], _ last: [CGRect]) -> Bool {
        guard current.count == last.count else { return false }
        return zip(current, last).allSatisfy {
            $0.insetBy(dx: -0.5, dy: -0.5).contains($1) && $1.insetBy(dx: -0.5, dy: -0.5).contains($0)
        }
    }

    @MainActor
    private func staysTrue(_ condition: () -> Bool) -> Bool {
        var steady = 0
        return wait(timeout: patience) {
            steady = condition() ? steady + 1 : 0
            return steady >= 4
        }
    }

    /// The identifiers of the stored messages on screen: `message.in.<id>` or `message.out.<id>`.
    @MainActor
    private func messageIds(in app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'message.'"))
            .allElementsBoundByIndex.map(\.identifier)
            .filter { $0.hasPrefix("message.in.") || $0.hasPrefix("message.out.") }
    }

    /// A stored message from Alfred that is not among `known`, with text containing `fragment`.
    @MainActor
    private func newReply(_ known: [String], containing fragment: String, in app: XCUIApplication) -> XCUIElement {
        let fresh = NSPredicate(format: "identifier BEGINSWITH 'message.out.' AND NOT (identifier IN %@)", known)
        let matching = NSPredicate(format: "label CONTAINS %@", fragment)
        return app.descendants(matching: .any).matching(NSCompoundPredicate(andPredicateWithSubpredicates: [fresh, matching])).firstMatch
    }

    // MARK: Screenshots

    /// Saves a screenshot of the app when `ALFRED_SHOTS` names a directory.
    @MainActor
    private func snapshot(_ name: String, _ app: XCUIApplication) {
        guard let directory = ProcessInfo.processInfo.environment["ALFRED_SHOTS"], !directory.isEmpty else { return }
        let folder = URL(fileURLWithPath: directory, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: folder.appending(path: name + ".png"))
    }

    // MARK: Pairing

    /// Launches the app, pairs it with the stack from the environment, and returns once the chat is connected.
    @MainActor
    private func launchPaired(measureComposer: Bool = false) throws -> XCUIApplication {
        guard let pairing = ProcessInfo.processInfo.environment["ALFRED_PAIRING"], !pairing.isEmpty else {
            throw XCTSkip("ALFRED_PAIRING is not set: start scripts/app-dev.ts --seed-documents and pass its pairing to run this test")
        }
        continueAfterFailure = false
        let app = alfredApp()
        if measureComposer {
            app.launchArguments.append("-AlfredMeasureAnnotationComposer")
        }
        app.launch()
        pairAlfred(app, pairing: pairing)
        XCTAssertTrue(element("composer", in: app).waitForExistence(timeout: patience))
        XCTAssertTrue(app.staticTexts["连接中…"].waitForNonExistence(timeout: patience), "the stream never connected")
        return app
    }

    // MARK: Waiting

    @MainActor
    private func openTab(_ name: String, in app: XCUIApplication) {
        app.tabBars.buttons[name].tap()
    }

    @MainActor
    private func element(_ identifier: String, in app: XCUIApplication, prefix: Bool = false) -> XCUIElement {
        if prefix {
            return app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", identifier)).firstMatch
        }
        return app.descendants(matching: .any).matching(identifier: identifier).firstMatch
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
