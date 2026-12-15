import AVFoundation
import XCTest

@testable import Alfred

final class LiveDictationFormatTests: XCTestCase {
    func testAFormatWithRateAndChannelsIsUsable() {
        XCTAssertTrue(LiveDictationSession.isUsableInput(sampleRate: 48000, channelCount: 1))
        XCTAssertTrue(LiveDictationSession.isUsableInput(sampleRate: 16000, channelCount: 2))
    }

    func testNoSampleRateIsNotUsable() {
        XCTAssertFalse(LiveDictationSession.isUsableInput(sampleRate: 0, channelCount: 1))
    }

    func testNoChannelsIsNotUsable() {
        XCTAssertFalse(LiveDictationSession.isUsableInput(sampleRate: 48000, channelCount: 0))
    }

    func testANonFiniteOrNegativeRateIsNotUsable() {
        XCTAssertFalse(LiveDictationSession.isUsableInput(sampleRate: .nan, channelCount: 1))
        XCTAssertFalse(LiveDictationSession.isUsableInput(sampleRate: -44100, channelCount: 1))
    }
}
