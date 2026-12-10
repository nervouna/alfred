import XCTest

@testable import Alfred

final class ReplyPacingTests: XCTestCase {
    private let start = Date(timeIntervalSinceReferenceDate: 1000)

    private func key(_ index: Int, run: String = "cccccc") -> ReplyPacing.Key {
        ReplyPacing.Key(runId: run, index: index)
    }

    func testPartsThatArriveTogetherShowOneAfterAnother() {
        var pacing = ReplyPacing()
        pacing.follow("cccccc", existing: 0)
        for index in 0..<3 { pacing.see(key(index), length: 10, now: start) }

        let gap = ReplyPacing.typingTime(10)
        XCTAssertTrue(pacing.shows(key(0), at: start))
        XCTAssertFalse(pacing.shows(key(1), at: start))
        XCTAssertTrue(pacing.isWaiting(at: start))
        XCTAssertEqual(pacing.nextShow(after: start), start.addingTimeInterval(gap))
        XCTAssertTrue(pacing.shows(key(1), at: start.addingTimeInterval(gap)))
        XCTAssertFalse(pacing.shows(key(2), at: start.addingTimeInterval(gap)))
        XCTAssertTrue(pacing.shows(key(2), at: start.addingTimeInterval(2 * gap)))
        XCTAssertFalse(pacing.isWaiting(at: start.addingTimeInterval(2 * gap)))
    }

    func testAPartThatArrivesLateShowsWhenItArrives() {
        var pacing = ReplyPacing()
        pacing.follow("cccccc", existing: 0)
        pacing.see(key(0), length: 10, now: start)
        let later = start.addingTimeInterval(30)
        pacing.see(key(1), length: 10, now: later)
        XCTAssertTrue(pacing.shows(key(1), at: later))
    }

    func testABubbleSeenAgainKeepsItsTime() {
        var pacing = ReplyPacing()
        pacing.follow("cccccc", existing: 0)
        pacing.see(key(0), length: 10, now: start)
        pacing.see(key(0), length: 10, now: start.addingTimeInterval(5))
        XCTAssertTrue(pacing.shows(key(0), at: start))
    }

    func testAnUnseenBubbleOfAFollowedRunWaits() {
        var pacing = ReplyPacing()
        pacing.follow("cccccc", existing: 0)
        XCTAssertFalse(pacing.shows(key(0), at: start))
    }

    func testTheBubblesARunHadWhenFollowedAndOtherRunsShowAtOnce() {
        var pacing = ReplyPacing()
        pacing.follow("cccccc", existing: 1)
        XCTAssertTrue(pacing.shows(key(0), at: start))
        XCTAssertTrue(pacing.shows(key(0, run: "dddddd"), at: start))
        XCTAssertFalse(pacing.isWaiting(at: start))
    }

    /// A chat that opens while Alfred writes shows every bubble of an unfollowed run, then follows the run: the stored
    /// messages and the draft's parts it had are seen after the follow, and none of them goes back to waiting.
    func testTheBubblesOnScreenWhenARunIsFollowedStayShown() {
        var pacing = ReplyPacing()
        for index in 0..<4 { XCTAssertTrue(pacing.shows(key(index), at: start)) }
        // One stored message and three draft parts.
        pacing.follow("cccccc", existing: 4)
        for index in 0..<4 { pacing.see(key(index), length: 10, now: start) }
        for index in 0..<4 { XCTAssertTrue(pacing.shows(key(index), at: start), "bubble \(index) went back to waiting") }
        XCTAssertFalse(pacing.isWaiting(at: start))

        // What the run writes after it is paced.
        let later = start.addingTimeInterval(5)
        pacing.see(key(4), length: 10, now: later)
        pacing.see(key(5), length: 10, now: later)
        XCTAssertTrue(pacing.shows(key(4), at: later))
        XCTAssertFalse(pacing.shows(key(5), at: later))
        XCTAssertTrue(pacing.shows(key(5), at: later.addingTimeInterval(ReplyPacing.typingTime(10))))
    }

    func testADraftPartIsKeptForAFollowedRunOnly() {
        var pacing = ReplyPacing()
        pacing.follow("cccccc", existing: 0)
        pacing.remember(key(1), text: "一")
        pacing.remember(key(1), text: "二")
        pacing.remember(key(0, run: "dddddd"), text: "三")
        XCTAssertEqual(pacing.draftText(key(1)), "二")
        XCTAssertNil(pacing.draftText(key(0, run: "dddddd")))
    }
}
