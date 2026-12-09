import AlfredKit
import XCTest

@testable import AlfredAppCore

final class MonthlySchedulePresentationTests: XCTestCase {
    private let taipei = TimeZone(identifier: "Asia/Taipei")!
    private let newYork = TimeZone(identifier: "America/New_York")!
    /// 2026-09-14 in UTC.
    private let now = Date(timeIntervalSince1970: 1_789_000_000)
    private let time = TimeOfDay(hour: 9, minute: 0)

    private func words(_ schedule: Schedule, device: TimeZone? = nil) -> String {
        SchedulePresentation.words(schedule, ownerZone: "Asia/Taipei", deviceZone: device ?? taipei, now: now)
    }

    func testAMonthlyScheduleListsItsDays() {
        XCTAssertEqual(words(.monthly(days: [1, 15], time: time)), "每月 1、15 日 09:00")
        XCTAssertEqual(words(.monthly(days: [31], time: time)), "每月 31 日 09:00")
    }

    func testRunsOfThreeOrMoreDaysAreShownAsARange() {
        XCTAssertEqual(words(.monthly(days: [1, 2, 3, 4, 5], time: time)), "每月 1–5 日 09:00")
        XCTAssertEqual(words(.monthly(days: [1, 2, 3, 10, 20, 21], time: time)), "每月 1–3、10、20、21 日 09:00")
    }

    func testAMonthlyScheduleNamesTheOwnersZoneWhenTheDeviceIsElsewhere() {
        XCTAssertEqual(words(.monthly(days: [1], time: time), device: newYork), "每月 1 日 09:00（台北时间）")
    }

    func testALastDayInThisYearShowsMonthAndDay() {
        let until = LocalDate(year: 2026, month: 12, day: 31)
        XCTAssertEqual(words(.daily(time: time, until: until)), "每天 09:00 到 12-31")
        XCTAssertEqual(words(.weekly(days: [1, 3], time: time, until: until)), "每周一、三 09:00 到 12-31")
        XCTAssertEqual(words(.monthly(days: [1, 2, 3], time: time, until: until)), "每月 1–3 日 09:00 到 12-31")
        XCTAssertEqual(words(.interval(hours: 6, until: until)), "每 6 小时 到 12-31")
    }

    func testALastDayInAnotherYearShowsTheYear() {
        XCTAssertEqual(words(.daily(time: time, until: LocalDate(year: 2027, month: 3, day: 5))), "每天 09:00 到 2027-03-05")
    }

    func testTheLastDayFollowsTheZoneNote() {
        XCTAssertEqual(
            words(.daily(time: time, until: LocalDate(year: 2026, month: 12, day: 31)), device: newYork),
            "每天 09:00（台北时间） 到 12-31"
        )
    }
}
