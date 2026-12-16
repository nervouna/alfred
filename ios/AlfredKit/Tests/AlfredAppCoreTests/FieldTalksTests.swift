import XCTest

@testable import AlfredAppCore

final class FieldTalksTests: XCTestCase {
    private func talks(
        mic: Bool = true, focused: Bool, empty: Bool, _ state: DictationState = .idle, holding: Bool = false
    ) -> Bool {
        composerFieldTalks(
            microphoneAvailable: mic, isFocused: focused, isDraftEmpty: empty, dictationState: state,
            isHolding: holding)
    }

    func testEmptyAndFocusedTalks() { XCTAssertTrue(talks(focused: true, empty: true)) }
    func testEmptyAndUnfocusedTalks() { XCTAssertTrue(talks(focused: false, empty: true)) }
    func testDraftAndFocusedDoesNotTalk() { XCTAssertFalse(talks(focused: true, empty: false)) }
    func testDraftAndUnfocusedDoesNotTalk() { XCTAssertFalse(talks(focused: false, empty: false)) }
    func testNoMicrophoneNeverTalks() {
        XCTAssertFalse(talks(mic: false, focused: true, empty: true))
        XCTAssertFalse(talks(mic: false, focused: false, empty: true, holding: true))
    }
    func testRunningDictationDoesNotStartAnother() {
        XCTAssertFalse(talks(focused: true, empty: true, .preparing))
        XCTAssertFalse(talks(focused: false, empty: true, .installing(0.5)))
    }
    func testHoldingKeepsTalking() {
        XCTAssertTrue(talks(focused: true, empty: true, .preparing, holding: true))
        XCTAssertTrue(talks(focused: false, empty: true, .listening(DictationTranscript()), holding: true))
        XCTAssertTrue(talks(focused: false, empty: false, holding: true))
    }
    func testFocusedDraftEndsAHold() { XCTAssertFalse(talks(focused: true, empty: false, holding: true)) }
}
