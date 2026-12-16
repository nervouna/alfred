import XCTest

@testable import AlfredAppCore

final class DictationStartFailureTests: XCTestCase {
    func testAStepWithoutAnErrorIsJustTheStep() {
        XCTAssertEqual(DictationStartFailure.suffix(for: DictationStartFailure(step: .format)), "format")
    }

    func testTheCodeFollowsTheStepWithTheDomainShortened() {
        let tap = DictationStartFailure(step: .tap, domain: "NSOSStatusErrorDomain", code: -10868)
        XCTAssertEqual(DictationStartFailure.suffix(for: tap), "tap NSOSStatus -10868")
        let session = DictationStartFailure(step: .session, domain: "com.apple.coreaudio.avfaudio", code: 561015905)
        XCTAssertEqual(session.suffix, "session coreaudio.avfaudio 561015905")
    }

    func testAnUnderlyingErrorGivesItsDomainAndCode() {
        let failure = DictationStartFailure(step: .engine, underlying: NSError(domain: "SFSpeechErrorDomain", code: 7))
        XCTAssertEqual(failure.suffix, "engine SFSpeech 7")
    }

    func testAnyOtherErrorIsNamedUnderStart() {
        XCTAssertEqual(DictationStartFailure.suffix(for: NSError(domain: NSCocoaErrorDomain, code: 4)), "start NSCocoa 4")
    }
}
