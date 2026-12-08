import AlfredKit
import XCTest

@testable import AlfredAppCore

final class BubbleCutTests: XCTestCase {
    private func message(_ id: String, runId: String? = nil, taskId: String? = nil, text: String = "text", direction: String = "out") throws -> Message {
        var object: [String: Any] = [
            "id": id, "channel": "app", "direction": direction, "text": text, "files": [Any](), "at": "2026-10-26T08:00:00.000Z",
        ]
        object["runId"] = runId
        object["taskId"] = taskId
        return try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testOneOfSeveralStoredMessagesOfAChatRunIsAPart() throws {
        let messages = [try message("a", runId: "k7m2qa"), try message("b", runId: "k7m2qa"), try message("c", runId: "k7m2qa")]
        let kinds = BubbleKinds(messages: messages, draftParts: [:])
        XCTAssertEqual(messages.map(kinds.kind(of:)), [.part, .part, .part])
    }

    func testTheOnlyMessageOfARunIsLongForm() throws {
        let only = try message("a", runId: "k7m2qa")
        XCTAssertEqual(BubbleKinds(messages: [only], draftParts: [:]).kind(of: only), .longForm)
    }

    func testAMessageOfATasksRunIsLongFormWhateverTheRunHolds() throws {
        let messages = [try message("a", runId: "k7m2qa", taskId: "t4w9xr"), try message("b", runId: "k7m2qa", taskId: "t4w9xr")]
        let kinds = BubbleKinds(messages: messages, draftParts: ["k7m2qa": 2])
        XCTAssertEqual(messages.map(kinds.kind(of:)), [.longForm, .longForm])
    }

    func testAMessageWithNoRunIsLongForm() throws {
        let first = try message("a")
        let second = try message("b")
        XCTAssertEqual(BubbleKinds(messages: [first, second], draftParts: [:]).kind(of: first), .longForm)
    }

    func testAFirstMessageAloneWhoseRunHasDraftPartsIsAPart() throws {
        let first = try message("a", runId: "k7m2qa")
        XCTAssertEqual(BubbleKinds(messages: [first], draftParts: ["k7m2qa": 2]).kind(of: first), .part)
        XCTAssertEqual(BubbleKinds(messages: [first], draftParts: ["p3r8wd": 2]).kind(of: first), .longForm)
    }

    func testAFirstMessageAloneWithNothingKnownIsLongForm() throws {
        let first = try message("a", runId: "k7m2qa")
        XCTAssertEqual(BubbleKinds(messages: [first], draftParts: [:]).kind(of: first), .longForm)
        XCTAssertEqual(BubbleKinds(messages: [first], draftParts: ["k7m2qa": 0]).kind(of: first), .longForm)
    }

    func testTheOwnersMessagesAndEmptyOnesDoNotMakeARunAReply() throws {
        let reply = try message("a", runId: "k7m2qa")
        let owners = try message("b", runId: "k7m2qa", direction: "in")
        let file = try message("c", runId: "k7m2qa", text: "")
        let kinds = BubbleKinds(messages: [reply, owners, file], draftParts: [:])
        XCTAssertEqual(kinds.kind(of: reply), .longForm)
    }

    func testADraftPartIsAPartUnlessItIsTheWholeReplyOfARunThatEnded() throws {
        let none = BubbleKinds(messages: [], draftParts: ["k7m2qa": 1])
        // A separator closed it while the run writes: more is to come.
        XCTAssertEqual(none.kind(ofDraftPartOf: "k7m2qa", isWhole: false), .part)
        // The run ended with one bubble: the stored message that replaces it is long-form too.
        XCTAssertEqual(none.kind(ofDraftPartOf: "k7m2qa", isWhole: true), .longForm)
        XCTAssertEqual(BubbleKinds(messages: [], draftParts: ["k7m2qa": 2]).kind(ofDraftPartOf: "k7m2qa", isWhole: true), .part)
        // The last part of a reply whose first messages are stored.
        let stored = BubbleKinds(messages: [try message("a", runId: "k7m2qa")], draftParts: ["k7m2qa": 1])
        XCTAssertEqual(stored.kind(ofDraftPartOf: "k7m2qa", isWhole: true), .part)
    }

    func testTheCutHasItsMarginPerKind() {
        let line = 20.0
        // Long-form: whole up to fifteen lines, cut past them.
        XCTAssertFalse(BubbleCut.isCut(fullHeight: 10 * line, lineHeight: line, kind: .longForm))
        XCTAssertFalse(BubbleCut.isCut(fullHeight: 15 * line, lineHeight: line, kind: .longForm))
        XCTAssertFalse(BubbleCut.isCut(fullHeight: 15 * line + 0.4, lineHeight: line, kind: .longForm))
        XCTAssertTrue(BubbleCut.isCut(fullHeight: 15 * line + 1, lineHeight: line, kind: .longForm))
        // A part: whole up to thirty lines.
        XCTAssertFalse(BubbleCut.isCut(fullHeight: 15 * line + 1, lineHeight: line, kind: .part))
        XCTAssertFalse(BubbleCut.isCut(fullHeight: 30 * line, lineHeight: line, kind: .part))
        XCTAssertTrue(BubbleCut.isCut(fullHeight: 30 * line + 1, lineHeight: line, kind: .part))
    }
}
