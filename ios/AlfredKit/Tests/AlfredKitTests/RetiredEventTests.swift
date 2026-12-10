import AlfredKit
import Foundation
import XCTest

/// Shapes the app no longer knows. The server's fixtures keep a few of them until the server drops them too.
enum RetiredFixtures {
    /// A watcher fixture of `fixtures/api/`: no Swift type reads it any more.
    static func contains(_ file: URL) -> Bool {
        file.lastPathComponent.hasPrefix("watcher-")
    }
}

final class RetiredEventTests: XCTestCase {
    private func decode(_ json: String) throws -> StreamEvent {
        try JSONDecoder().decode(StreamEvent.self, from: Data(json.utf8))
    }

    func testAWatcherUpdatedAndAWatcherRemovedEventChangeNothingButTheResumePoint() throws {
        let updated = try decode(#"""
        {"id":41,"at":"2026-11-29T08:00:00.000Z","type":"watcher.updated","data":{"id":"t4vq8n","title":"VPS 价格页","url":"https://prices.example.com/vps.json","pointer":"/plans/0/price","condition":{"kind":"changes"},"intervalMinutes":360,"status":"paused","pausedBy":"owner","failures":0,"lastValue":"4.5","lastCheckedAt":"2026-11-29T06:00:00.000Z","createdAt":"2026-11-27T02:00:00.000Z","updatedAt":"2026-11-29T08:00:00.000Z"}}
        """#)
        let removed = try decode(#"{"id":44,"at":"2026-11-29T08:05:00.000Z","type":"watcher.removed","data":{"id":"t4vq8n"}}"#)
        for (event, type) in [(updated, "watcher.updated"), (removed, "watcher.removed")] {
            guard case let .event(stored) = event else { return XCTFail("expected a stored event, got \(event)") }
            XCTAssertEqual(stored.payload, .unknown(type: type))
        }

        var chats = Chats()
        chats.apply(try streamEvent("events/message-created-app-in.json"))
        chats.apply(try streamEvent("events/run-updated-bot.json"))
        let before = chats

        chats.apply(updated)
        chats.apply(removed)
        XCTAssertEqual(chats.lastEventId, 44)
        XCTAssertEqual(chats.alfred.messages, before.alfred.messages)
        XCTAssertEqual(chats.alfred.runs, before.alfred.runs)
        XCTAssertEqual(chats.bots, before.bots)
        XCTAssertEqual(chats.runs, before.runs)
        XCTAssertEqual(chats.timeline(botId: "x")?.runs, before.timeline(botId: "x")?.runs)
    }
}
