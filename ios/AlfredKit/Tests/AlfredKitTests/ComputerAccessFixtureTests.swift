import AlfredKit
import Foundation
import XCTest

final class ComputerAccessFixtureTests: XCTestCase {
    private func decodeEvent(_ name: String) throws -> Event {
        let data = try Data(contentsOf: Fixtures.directory.appending(path: name))
        return try JSONDecoder().decode(Event.self, from: data)
    }

    private func change(_ name: String) throws -> ComputerAccessChange {
        let event = try decodeEvent("events/\(name)")
        guard case let .computerAccess(change) = event.payload else {
            XCTFail("expected a computer.access event, got \(event.payload)")
            throw CancellationError()
        }
        return change
    }

    func testObserveGrantToAlfred() throws {
        let value = try change("computer-access-observe.json")
        XCTAssertEqual(value.botId, "alfred")
        XCTAssertEqual(value.computerId, "dev-laptop-1")
        XCTAssertEqual(value.computerName, "书房的 Mac")
        XCTAssertEqual(value.profile, .observe)
    }

    func testOperateGrantToABot() throws {
        let value = try change("computer-access-operate.json")
        XCTAssertEqual(value.botId, "x")
        XCTAssertEqual(value.profile, .operate)
    }

    func testNoneWithdraws() throws {
        XCTAssertEqual(try change("computer-access-none.json").profile, .none)
    }

    func testTheEventIsNotPartOfTheChatTimeline() throws {
        var timeline = Timeline()
        let event = try decodeEvent("events/computer-access-operate.json")
        timeline.apply(.event(event))
        XCTAssertTrue(timeline.messages.isEmpty)
    }
}
