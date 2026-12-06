import AlfredKit
import Foundation
import XCTest

final class ScheduleFixtureTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(contentsOf: Fixtures.directory.appending(path: name)))
    }

    private func schedule(_ json: String) throws -> Schedule {
        try JSONDecoder().decode(Schedule.self, from: Data(json.utf8))
    }

    private func json(_ schedule: Schedule) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(schedule)) as? [String: Any])
    }

    private let nine = TimeOfDay(hour: 9, minute: 0)

    func testMonthlyTaskEventCarriesItsDaysTimeAndLastDay() throws {
        guard case let .taskUpdated(task) = try decode(Event.self, "events/task-updated-monthly.json").payload else {
            return XCTFail("expected a task.updated event")
        }
        XCTAssertEqual(task.schedule, .monthly(days: [1, 2, 3, 4, 5], time: nine, until: LocalDate(year: 2027, month: 6, day: 30)))
    }

    func testMonthlyAndDailyCommandsCarryUntil() throws {
        guard case let .taskCreate(monthly) = try decode(Command.self, "commands/task-create-monthly.json") else {
            return XCTFail("expected task.create")
        }
        XCTAssertEqual(monthly.schedule, .monthly(days: [1, 2, 3, 4, 5], time: nine, until: LocalDate(year: 2027, month: 6, day: 30)))
        guard case let .taskCreate(daily) = try decode(Command.self, "commands/task-create-daily-until.json") else {
            return XCTFail("expected task.create")
        }
        XCTAssertEqual(daily.schedule, .daily(time: nine, until: LocalDate(year: 2026, month: 12, day: 31)))
    }

    func testEveryRecurringKindEncodesUntilWhenSetAndOmitsItOtherwise() throws {
        let last = LocalDate(year: 2026, month: 12, day: 31)
        let recurring: [(Schedule, Schedule)] = [
            (.daily(time: nine), .daily(time: nine, until: last)),
            (.weekly(days: [1, 3], time: nine), .weekly(days: [1, 3], time: nine, until: last)),
            (.monthly(days: [1, 31], time: nine), .monthly(days: [1, 31], time: nine, until: last)),
            (.interval(hours: 6), .interval(hours: 6, until: last)),
        ]
        for (open, ended) in recurring {
            XCTAssertNil(try json(open)["until"], "\(open)")
            XCTAssertEqual(try json(ended)["until"] as? String, "2026-12-31", "\(ended)")
            XCTAssertEqual(try JSONDecoder().decode(Schedule.self, from: JSONEncoder().encode(ended)), ended)
            XCTAssertEqual(try JSONDecoder().decode(Schedule.self, from: JSONEncoder().encode(open)), open)
        }
    }

    func testSchedulesFromBeforeUntilStillDecodeWithoutOne() throws {
        XCTAssertEqual(try schedule(#"{"kind":"daily","time":"09:00"}"#), .daily(time: nine))
        XCTAssertEqual(try schedule(#"{"kind":"weekly","days":[1,3],"time":"09:00"}"#), .weekly(days: [1, 3], time: nine))
        XCTAssertEqual(try schedule(#"{"kind":"interval","hours":6}"#), .interval(hours: 6))
    }

    func testMonthlyDaysThatBreakTheContractDoNotDecode() throws {
        for days in ["[]", "[0,1]", "[1,32]", "[5,1]", "[1,1]"] {
            XCTAssertThrowsError(try schedule(#"{"kind":"monthly","days":\#(days),"time":"09:00"}"#), days)
        }
        XCTAssertNoThrow(try schedule(#"{"kind":"monthly","days":[1,15,31],"time":"09:00"}"#))
    }

    func testAnUntilThatIsNotADateOnTheCalendarDoesNotDecode() throws {
        for until in ["2026-12-1", "2026-13-01", "2026-02-30", "2027-02-29", "2026-00-10", "2026-12-00", "26-12-31", "2026/12/31"] {
            XCTAssertThrowsError(try schedule(#"{"kind":"daily","time":"09:00","until":"\#(until)"}"#), until)
        }
        XCTAssertEqual(
            try schedule(#"{"kind":"daily","time":"09:00","until":"2028-02-29"}"#),
            .daily(time: nine, until: LocalDate(year: 2028, month: 2, day: 29))
        )
    }

    func testTheInvalidCommandFixturesAboutMonthlyAndUntilAreRefusedWhereAClientCanTell() throws {
        // A client decodes leniently, as the contract says of events, so a once schedule with an `until` loses the
        // key instead of failing; the server's strict commands refuse it.
        let lenient: Set<String> = ["task-create-once-until.json"]
        let files = try Fixtures.jsonFiles(in: "invalid-commands").filter {
            $0.lastPathComponent.hasPrefix("task-create-monthly-") || $0.lastPathComponent.contains("until")
        }
        XCTAssertEqual(files.count, 8)
        for file in files where !lenient.contains(file.lastPathComponent) {
            XCTAssertThrowsError(try JSONDecoder().decode(Command.self, from: Data(contentsOf: file)), file.lastPathComponent)
        }
        let once = try decode(Command.self, "invalid-commands/task-create-once-until.json")
        guard case let .taskCreate(draft) = once, case .once = draft.schedule else { return XCTFail("expected a once schedule") }
        XCTAssertNil(try json(draft.schedule)["until"])
    }

    func testAnUnknownKindDoesNotDecode() throws {
        XCTAssertThrowsError(try schedule(#"{"kind":"yearly","time":"09:00"}"#))
    }
}
