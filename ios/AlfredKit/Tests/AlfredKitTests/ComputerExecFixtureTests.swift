import AlfredKit
import Foundation
import XCTest

final class ComputerExecFixtureTests: XCTestCase {
    private func decodeEvent(_ name: String) throws -> Event {
        let data = try Data(contentsOf: Fixtures.directory.appending(path: name))
        return try JSONDecoder().decode(Event.self, from: data)
    }

    private func record(_ name: String) throws -> ComputerExecRecord {
        let event = try decodeEvent("events/\(name)")
        guard case let .computerExec(record) = event.payload else {
            XCTFail("expected a computer.exec event, got \(event.payload)")
            throw CancellationError()
        }
        return record
    }

    func testObserveCallThatExitedZero() throws {
        let value = try record("computer-exec-observe.json")
        XCTAssertEqual(value.botId, "alfred")
        XCTAssertEqual(value.computerId, "dev-laptop-1")
        XCTAssertEqual(value.argv, ["df", "-h", "/"])
        XCTAssertNil(value.cwd)
        XCTAssertFalse(value.cut)
        XCTAssertEqual(value.profile, .observe)
        XCTAssertEqual(value.exitCode, 0)
        XCTAssertNil(value.error)
        XCTAssertEqual(value.stdoutBytes, 212)
    }

    func testOperateCallStoppedByTimeout() throws {
        let value = try record("computer-exec-operate-timeout.json")
        XCTAssertEqual(value.botId, "x")
        XCTAssertEqual(value.profile, .operate)
        XCTAssertNil(value.exitCode)
        XCTAssertEqual(value.signal, "SIGTERM")
        XCTAssertEqual(value.stoppedBy, .timeout)
        XCTAssertEqual(value.cwd, "/home/me/project")
    }

    func testOfflineCallHasAnErrorAndNoExit() throws {
        let value = try record("computer-exec-offline.json")
        XCTAssertEqual(value.error, .offline)
        XCTAssertNil(value.exitCode)
    }

    func testCutCommandIsFlagged() throws {
        XCTAssertTrue(try record("computer-exec-cut.json").cut)
    }

    func testTheEventIsNotPartOfTheChatTimeline() throws {
        var timeline = Timeline()
        timeline.apply(.event(try decodeEvent("events/computer-exec-observe.json")))
        XCTAssertTrue(timeline.messages.isEmpty)
    }
}
