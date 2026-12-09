import AlfredKit
import XCTest

@testable import AlfredAppCore

final class TaskFormTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_792_000_000)

    private func task(_ schedule: [String: Any]) throws -> AlfredTask {
        try TestData.task("t1", schedule: schedule)
    }

    private let monthly: [String: Any] = ["kind": "monthly", "days": [1, 15, 31], "time": "09:30"]
    private let dailyUntil: [String: Any] = ["kind": "daily", "time": "08:00", "until": "2026-12-31"]

    // MARK: Showing a task keeps what it has

    func testAMonthlyTaskShowsAsMonthlyWithItsDaysAndTime() throws {
        let form = TaskForm(editing: try task(monthly))
        XCTAssertEqual(form.kind, .monthly)
        XCTAssertEqual(form.monthDays, [1, 15, 31])
        XCTAssertEqual(form.time, TimeOfDay(hour: 9, minute: 30))
        XCTAssertEqual(form.schedule, .monthly(days: [1, 15, 31], time: TimeOfDay(hour: 9, minute: 30)))
    }

    func testEveryRecurringKindKeepsItsLastDay() throws {
        let day = LocalDate(year: 2026, month: 12, day: 31)
        let schedules: [[String: Any]] = [
            dailyUntil,
            ["kind": "weekly", "days": [1, 3], "time": "08:00", "until": "2026-12-31"],
            ["kind": "monthly", "days": [5], "time": "08:00", "until": "2026-12-31"],
            ["kind": "interval", "hours": 6, "until": "2026-12-31"],
        ]
        for object in schedules {
            let form = TaskForm(editing: try task(object))
            XCTAssertEqual(form.until, day, "\(object)")
            XCTAssertEqual(form.schedule, try task(object).schedule, "\(object)")
        }
    }

    // MARK: Untouched schedule sends no schedule

    func testEditingOnlyTheTitleOfAMonthlyTaskSendsNoSchedule() throws {
        var form = TaskForm(editing: try task(monthly))
        form.title = "新标题"
        let changes = try XCTUnwrap(form.changes())
        XCTAssertEqual(changes.title, "新标题")
        XCTAssertNil(changes.schedule)
    }

    func testEditingOnlyTheTitleOfADailyTaskWithALastDaySendsNoSchedule() throws {
        var form = TaskForm(editing: try task(dailyUntil))
        form.title = "新标题"
        let changes = try XCTUnwrap(form.changes())
        XCTAssertEqual(changes.title, "新标题")
        XCTAssertNil(changes.schedule)
    }

    func testEditingOnlyTheCapSendsNoSchedule() throws {
        var form = TaskForm(editing: try task(monthly))
        form.budgetText = "3"
        let changes = try XCTUnwrap(form.changes())
        XCTAssertEqual(changes.budgetUsd, 3)
        XCTAssertNil(changes.schedule)
    }

    func testAnUntouchedFormHasNoChanges() throws {
        XCTAssertNil(TaskForm(editing: try task(monthly)).changes())
        XCTAssertNil(TaskForm(editing: try task(dailyUntil)).changes())
    }

    func testAScheduleWrittenInAnotherOrderIsStillUntouched() throws {
        // The contract has days ascending; a form must not turn another order into a change.
        var form = TaskForm(editing: try task(["kind": "weekly", "days": [5, 1], "time": "08:00"]))
        form.title = "新标题"
        XCTAssertNil(try XCTUnwrap(form.changes()).schedule)
    }

    func testTouchingAndPuttingBackAScheduleFieldIsUntouched() throws {
        var form = TaskForm(editing: try task(monthly))
        form.monthDays.insert(2)
        form.monthDays.remove(2)
        XCTAssertNil(form.changes())
    }

    // MARK: Touched schedule sends the whole schedule

    func testChangingAMonthDaySendsTheNewSchedule() throws {
        var form = TaskForm(editing: try task(monthly))
        form.monthDays.insert(2)
        XCTAssertEqual(form.changes()?.schedule, .monthly(days: [1, 2, 15, 31], time: TimeOfDay(hour: 9, minute: 30)))
    }

    func testChangingTheTimeOfAMonthlyTaskKeepsItsLastDay() throws {
        var form = TaskForm(editing: try task(["kind": "monthly", "days": [5], "time": "08:00", "until": "2026-12-31"]))
        form.time = TimeOfDay(hour: 10, minute: 0)
        XCTAssertEqual(
            form.changes()?.schedule,
            .monthly(days: [5], time: TimeOfDay(hour: 10, minute: 0), until: LocalDate(year: 2026, month: 12, day: 31))
        )
    }

    func testRemovingTheLastDaySendsAScheduleWithoutIt() throws {
        var form = TaskForm(editing: try task(dailyUntil))
        form.until = nil
        XCTAssertEqual(form.changes()?.schedule, .daily(time: TimeOfDay(hour: 8, minute: 0)))
    }

    func testAddingALastDayToADailyTask() throws {
        var form = TaskForm(editing: try task(["kind": "daily", "time": "08:00"]))
        form.until = LocalDate(year: 2027, month: 1, day: 5)
        XCTAssertEqual(form.changes()?.schedule, .daily(time: TimeOfDay(hour: 8, minute: 0), until: LocalDate(year: 2027, month: 1, day: 5)))
    }

    func testSwitchingAMonthlyTaskToDailyIsAChange() throws {
        var form = TaskForm(editing: try task(monthly))
        form.kind = .daily
        XCTAssertEqual(form.changes()?.schedule, .daily(time: TimeOfDay(hour: 9, minute: 30)))
    }

    // MARK: A new form

    func testANewMonthlyTaskSendsItsDaysTimeAndLastDay() {
        var form = TaskForm(now: now)
        form.title = "月报"
        form.brief = "写月报"
        form.kind = .monthly
        form.monthDays = [3, 1, 2]
        form.time = TimeOfDay(hour: 9, minute: 0)
        form.until = LocalDate(year: 2027, month: 6, day: 30)
        XCTAssertEqual(
            form.draft().schedule,
            .monthly(days: [1, 2, 3], time: TimeOfDay(hour: 9, minute: 0), until: LocalDate(year: 2027, month: 6, day: 30))
        )
    }

    func testTheKindsOfferMonthlyAndTitleIt() {
        XCTAssertTrue(TaskForm.ordinaryKinds.contains(.monthly))
        XCTAssertEqual(TaskForm.Kind.monthly.title, "每月")
    }

    func testAMonthlyFormWithNoDayIsRefused() {
        var form = TaskForm(now: now)
        form.title = "月报"
        form.brief = "写月报"
        form.kind = .monthly
        form.monthDays = []
        XCTAssertEqual(form.problems(now: now), [.noMonthDay])
    }

    func testALastDayIsKeptWhenTheKindChangesButNotSentForAOneTimeRun() {
        var form = TaskForm(now: now)
        form.until = LocalDate(year: 2027, month: 6, day: 30)
        form.kind = .once
        XCTAssertEqual(form.schedule, .once(at: form.onceAt))
        form.kind = .interval
        XCTAssertEqual(form.schedule, .interval(hours: 6, until: LocalDate(year: 2027, month: 6, day: 30)))
    }

    func testTheLastDayConvertsToAndFromADate() {
        let day = LocalDate(year: 2026, month: 12, day: 31)
        XCTAssertEqual(TaskForm.localDate(of: TaskForm.date(of: day)), day)
    }

    func testTurningTheLastDayOnStartsAtTheDraftAndOffClearsIt() {
        var form = TaskForm(now: now)
        XCTAssertNil(form.until)
        form.setLastDay(on: true)
        XCTAssertEqual(form.until, form.lastDayDraft)
        form.setLastDay(on: false)
        XCTAssertNil(form.until)
    }
}
