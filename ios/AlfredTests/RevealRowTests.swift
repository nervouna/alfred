import AlfredKit
import XCTest

@testable import Alfred

/// A reveal request names a timeline item (`m-<message id>`), and the chat's list gives a stored message of a run the id of
/// its place in the run's reply: the row to scroll to and to look for on screen is the list's.
final class RevealRowTests: XCTestCase {
    private func message(_ id: String, direction: String = "out", runId: String? = nil) throws -> Message {
        var object: [String: Any] = [
            "id": id, "channel": "app", "direction": direction, "text": "x", "files": [Any](), "at": "2026-11-28T03:00:00.000Z",
        ]
        object["runId"] = runId
        return try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testAStoredMessageOfARunIsTheRowOfItsPlaceInTheReply() throws {
        let messages = [
            try message("m1", direction: "in"),
            try message("m2", runId: "r1"),
            try message("m3", runId: "r1"),
            try message("m4", runId: "r2"),
        ]
        let keys = ReplyKeys(messages)
        XCTAssertEqual(keys.rowId(forItem: "m-m3"), "reply.r1.1", "the second message of its run")
        XCTAssertEqual(keys.rowId(forItem: "m-m2"), "reply.r1.0")
        XCTAssertEqual(keys.rowId(forItem: "m-m4"), "reply.r2.0")
    }

    func testAMessageWithoutARunAndAQuestionKeepTheirItemIds() throws {
        let keys = ReplyKeys([try message("m1", direction: "in"), try message("m2"), try message("m3", runId: "r1")])
        XCTAssertEqual(keys.rowId(forItem: "m-m1"), "m-m1")
        XCTAssertEqual(keys.rowId(forItem: "m-m2"), "m-m2")
        XCTAssertEqual(keys.rowId(forItem: "q-q1"), "q-q1")
        XCTAssertEqual(keys.rowId(forItem: "m-unknown"), "m-unknown")
    }
}
