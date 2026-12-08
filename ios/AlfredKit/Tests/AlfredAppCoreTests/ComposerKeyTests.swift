import AlfredAppCore
import XCTest

final class ComposerKeyTests: XCTestCase {
    func testReturnSendsAndShiftReturnInsertsANewline() {
        XCTAssertEqual(ComposerKey.action(shiftHeld: false), .send)
        XCTAssertEqual(ComposerKey.action(shiftHeld: true), .newline)
    }

    func testBlankTextIsNotSent() {
        XCTAssertFalse(ComposerKey.canSend(" \n\t"))
        XCTAssertTrue(ComposerKey.canSend(" 你好 "))
        XCTAssertTrue(ComposerKey.canSend(" \n", hasAttachments: true))
    }

    func testReturnSendsWhenSendingIsAllowed() {
        XCTAssertEqual(ComposerKey.returnPress(shiftHeld: false, hasMarkedText: false, canSend: true), .send)
    }

    func testReturnDoesNothingWhenSendingIsNotAllowed() {
        XCTAssertEqual(ComposerKey.returnPress(shiftHeld: false, hasMarkedText: false, canSend: false), .nothing)
    }

    func testShiftReturnInsertsANewlineWhetherOrNotSendingIsAllowed() {
        XCTAssertEqual(ComposerKey.returnPress(shiftHeld: true, hasMarkedText: false, canSend: true), .newline)
        XCTAssertEqual(ComposerKey.returnPress(shiftHeld: true, hasMarkedText: false, canSend: false), .newline)
    }

    func testWhileTextIsComposingReturnConfirmsTheCandidateAndDoesNotSend() {
        for shiftHeld in [false, true] {
            for canSend in [false, true] {
                XCTAssertEqual(
                    ComposerKey.returnPress(shiftHeld: shiftHeld, hasMarkedText: true, canSend: canSend),
                    .confirmComposition,
                    "shift \(shiftHeld), canSend \(canSend)"
                )
            }
        }
    }
}
