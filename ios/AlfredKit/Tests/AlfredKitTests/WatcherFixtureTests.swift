import AlfredKit
import Foundation
import XCTest

final class WatcherFixtureTests: XCTestCase {
    private func decodeEvent(_ name: String) throws -> Event {
        try JSONDecoder().decode(Event.self, from: Data(contentsOf: Fixtures.directory.appending(path: name)))
    }

    private func date(_ text: String) throws -> Date {
        try Date.ISO8601FormatStyle().parse(text)
    }

    func testPausedByOwnerWatcherFieldsAreDecoded() throws {
        let event = try decodeEvent("events/watcher-updated-changes.json")
        guard case let .watcherUpdated(watcher) = event.payload else {
            return XCTFail("expected a watcher.updated event, got \(event.payload)")
        }
        XCTAssertEqual(watcher.id, "t4vq8n")
        XCTAssertNil(watcher.botId)
        XCTAssertEqual(watcher.condition, .changes)
        XCTAssertEqual(watcher.intervalMinutes, 360)
        XCTAssertNil(watcher.taskId)
        XCTAssertEqual(watcher.status, .paused)
        XCTAssertEqual(watcher.pausedBy, .owner)
        XCTAssertEqual(watcher.failures, 0)
        XCTAssertEqual(watcher.lastValue, "4.5")
        XCTAssertNil(watcher.lastHitAt)
        XCTAssertNil(watcher.lastError)
        XCTAssertEqual(watcher.updatedAt, try date("2026-11-29T08:00:00Z"))
    }

    func testBotWatcherCarriesItsBotAndTheTaskItWakes() throws {
        let event = try decodeEvent("events/watcher-updated-contains-bot.json")
        guard case let .watcherUpdated(watcher) = event.payload else {
            return XCTFail("expected a watcher.updated event, got \(event.payload)")
        }
        XCTAssertEqual(watcher.botId, "x")
        XCTAssertEqual(watcher.taskId, "p3r8vx")
        XCTAssertEqual(watcher.condition, .contains(value: "in stock"))
        XCTAssertEqual(watcher.status, .active)
        XCTAssertNil(watcher.pausedBy)
        XCTAssertEqual(watcher.lastHitAt, try date("2026-11-29T07:30:00Z"))
    }

    func testWatcherPausedByFailuresKeepsItsLastError() throws {
        let event = try decodeEvent("events/watcher-updated-paused-failures.json")
        guard case let .watcherUpdated(watcher) = event.payload else {
            return XCTFail("expected a watcher.updated event, got \(event.payload)")
        }
        XCTAssertEqual(watcher.status, .paused)
        XCTAssertEqual(watcher.pausedBy, .failures)
        XCTAssertEqual(watcher.failures, 5)
        XCTAssertEqual(watcher.condition, .equals(value: "available"))
        XCTAssertEqual(watcher.lastError, "HTTP 503 from tickets.example.com")
    }

    func testWatcherRemovedCarriesItsIdAndNoBot() throws {
        let event = try decodeEvent("events/watcher-removed.json")
        guard case let .watcherRemoved(id, botId) = event.payload else {
            return XCTFail("expected a watcher.removed event, got \(event.payload)")
        }
        XCTAssertEqual(id, "t4vq8n")
        XCTAssertNil(botId)
    }

    func testWatcherListDecodesTheAlfredWatchersOfTheStory() throws {
        let data = try Data(contentsOf: Fixtures.directory.appending(path: "responses/watcher-list.json"))
        let list = try JSONDecoder().decode(WatcherList.self, from: data)
        XCTAssertEqual(list.watchers.map(\.id), ["t4vq8n", "h9rw2c"])
        XCTAssertEqual(list.watchers.map(\.status), [.active, .paused])
        XCTAssertNil(list.watchers[0].lastError)
        XCTAssertEqual(list.watchers[1].lastError, "HTTP 503 from tickets.example.com")
    }

    func testConditionKindsRoundTripAndAnUnknownKindDoesNotDecode() throws {
        for condition in [WatcherCondition.changes, .equals(value: "available"), .contains(value: "in stock")] {
            let data = try JSONEncoder().encode(condition)
            XCTAssertEqual(try JSONDecoder().decode(WatcherCondition.self, from: data), condition)
        }
        XCTAssertThrowsError(try JSONDecoder().decode(WatcherCondition.self, from: Data(#"{"kind":"regex"}"#.utf8)))
    }
}
