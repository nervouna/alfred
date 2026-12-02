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

    func testARecordFromBeforeTheFileAndJobToolsHasNoToolFields() throws {
        let value = try record("computer-exec-observe.json")
        XCTAssertNil(value.tool)
        XCTAssertNil(value.jobId)
        XCTAssertNil(value.started)
        XCTAssertNil(value.stdinBytes)
    }

    func testReadAndWriteRecordsNameTheirToolAndCountTheContent() throws {
        let read = try record("computer-exec-read.json")
        XCTAssertEqual(read.tool, .read)
        XCTAssertEqual(read.stdoutBytes, 1204)
        XCTAssertNil(read.stdinBytes)
        let write = try record("computer-exec-write.json")
        XCTAssertEqual(write.tool, .write)
        XCTAssertEqual(write.profile, .operate)
        XCTAssertEqual(write.stdinBytes, 2048)
    }

    func testALongJobHasAStartRecordAndAnEndRecordWithTheSameId() throws {
        let started = try record("computer-exec-job-started.json")
        let ended = try record("computer-exec-job-ended.json")
        XCTAssertEqual(started.tool, .job)
        XCTAssertEqual(started.started, true)
        XCTAssertNil(started.exitCode)
        XCTAssertNil(ended.started)
        XCTAssertEqual(ended.exitCode, 0)
        XCTAssertEqual(ended.durationMs, 1_800_000)
        XCTAssertEqual(started.jobId, "5b1c1f0e-7a8e-4d6c-9a52-2f1d3c4b5a69")
        XCTAssertEqual(started.jobId, ended.jobId)
    }

    func testTheEventIsNotPartOfTheChatTimeline() throws {
        var timeline = Timeline()
        for name in ["observe", "read", "write", "job-started", "job-ended"] {
            timeline.apply(.event(try decodeEvent("events/computer-exec-\(name).json")))
        }
        XCTAssertTrue(timeline.messages.isEmpty)
    }
}
