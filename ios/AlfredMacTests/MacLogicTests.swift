import AlfredKit
import XCTest

final class PairingFileTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appending(path: "pairing-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    func testReadsTheTextOfAFile() throws {
        let url = directory.appending(path: "pairing.json")
        try Data(#"{"url":"http://127.0.0.1:8787"}"#.utf8).write(to: url)
        XCTAssertEqual(try PairingFile.text(at: url), #"{"url":"http://127.0.0.1:8787"}"#)
    }

    func testAMissingFileIsUnreadable() {
        XCTAssertThrowsError(try PairingFile.text(at: directory.appending(path: "none.json"))) {
            XCTAssertEqual($0 as? PairingFile.Failure, .unreadable)
        }
    }

    func testALargeFileIsNotRead() throws {
        let url = directory.appending(path: "big.json")
        try Data(repeating: 0x20, count: PairingFile.maxBytes + 1).write(to: url)
        XCTAssertThrowsError(try PairingFile.text(at: url)) {
            XCTAssertEqual($0 as? PairingFile.Failure, .tooLarge)
        }
    }

    func testABinaryFileIsNotText() throws {
        let url = directory.appending(path: "bin.json")
        try Data([0xFF, 0xFE, 0xFD]).write(to: url)
        XCTAssertThrowsError(try PairingFile.text(at: url)) {
            XCTAssertEqual($0 as? PairingFile.Failure, .notText)
        }
    }
}

final class ChatSelectionTests: XCTestCase {
    private func bots(_ count: Int) -> [String] {
        (0..<count).map { "b\($0)" }
    }

    func testAlfredIsFirstThenTheBotsInOrder() {
        XCTAssertEqual(ChatSelection.chatIds(botIds: bots(2)), [Bot.alfredId, "b0", "b1"])
    }

    func testShortcutsCountFromOneAndStopAtNineOrTheLastChat() {
        let ids = ChatSelection.chatIds(botIds: bots(11))
        XCTAssertEqual(ChatSelection.chatId(forShortcut: 1, in: ids), Bot.alfredId)
        XCTAssertEqual(ChatSelection.chatId(forShortcut: 9, in: ids), "b7")
        XCTAssertNil(ChatSelection.chatId(forShortcut: 0, in: ids))
        XCTAssertNil(ChatSelection.chatId(forShortcut: 10, in: ids))
        XCTAssertNil(ChatSelection.chatId(forShortcut: 3, in: ChatSelection.chatIds(botIds: bots(1))))
    }

    func testAChatThatLeftTheListFallsBackToAlfred() {
        let ids = ChatSelection.chatIds(botIds: bots(1))
        XCTAssertEqual(ChatSelection.resolved("b0", in: ids), "b0")
        XCTAssertEqual(ChatSelection.resolved("gone", in: ids), Bot.alfredId)
    }
}

final class ComposerKeyTests: XCTestCase {
    func testReturnSendsAndShiftReturnInsertsANewline() {
        XCTAssertEqual(ComposerKey.action(shiftHeld: false), .send)
        XCTAssertEqual(ComposerKey.action(shiftHeld: true), .newline)
    }

    func testBlankTextIsNotSent() {
        XCTAssertFalse(ComposerKey.canSend(" \n\t"))
        XCTAssertTrue(ComposerKey.canSend(" 你好 "))
    }
}

final class ChatFollowingTests: XCTestCase {
    func testFollowsAtFirst() {
        XCTAssertTrue(ChatFollowing().follows)
        XCTAssertTrue(ChatFollowing().shouldScroll(readerScrolling: false))
    }

    func testNearTheEndIsWithinAThreshold() {
        XCTAssertTrue(ChatFollowing.isNear(distanceFromEnd: -20))
        XCTAssertTrue(ChatFollowing.isNear(distanceFromEnd: 0))
        XCTAssertTrue(ChatFollowing.isNear(distanceFromEnd: ChatFollowing.nearEnd))
        XCTAssertFalse(ChatFollowing.isNear(distanceFromEnd: ChatFollowing.nearEnd + 1))
    }

    func testScrollingUpStopsFollowing() {
        var following = ChatFollowing()
        following.scrolled(isNearEnd: false, byReader: true)
        XCTAssertFalse(following.follows)
        XCTAssertFalse(following.shouldScroll(readerScrolling: false))
    }

    func testScrollingBackToTheEndResumes() {
        var following = ChatFollowing()
        following.scrolled(isNearEnd: false, byReader: true)
        following.scrolled(isNearEnd: true, byReader: true)
        XCTAssertTrue(following.follows)
    }

    func testGrowingContentDoesNotStopFollowing() {
        var following = ChatFollowing()
        following.scrolled(isNearEnd: false, byReader: false)
        XCTAssertTrue(following.follows)
    }

    func testReturningToTheEndWithoutTheReaderDoesNotResume() {
        var following = ChatFollowing()
        following.scrolled(isNearEnd: false, byReader: true)
        following.scrolled(isNearEnd: true, byReader: false)
        XCTAssertFalse(following.follows)
    }

    func testAReaderScrollEndingFarFromTheEndStops() {
        var following = ChatFollowing()
        following.readerScrollChanged(isNearEnd: false)
        XCTAssertFalse(following.follows)
        following.readerScrollChanged(isNearEnd: true)
        XCTAssertTrue(following.follows)
    }

    func testSendingResumes() {
        var following = ChatFollowing()
        following.scrolled(isNearEnd: false, byReader: true)
        following.readerSent()
        XCTAssertTrue(following.follows)
    }

    func testDoesNotScrollWhileTheReaderScrolls() {
        XCTAssertFalse(ChatFollowing().shouldScroll(readerScrolling: true))
    }
}

final class LiveReplyIdentityTests: XCTestCase {
    func testADraftPartAfterStoredMessagesTakesTheNextIndex() {
        let identity = LiveReplyIdentity(storedRunIds: ["r1", "r1", "r2"])
        XCTAssertEqual(identity.id(runId: "r1", index: 0), "r1.2")
        XCTAssertEqual(identity.id(runId: "r1", index: 1), "r1.3")
    }

    func testARunWithNothingStoredStartsAtZero() {
        let identity = LiveReplyIdentity(storedRunIds: ["r2"])
        XCTAssertEqual(identity.id(runId: "r1", index: 0), "r1.0")
    }
}

final class ChatSeenGateTests: XCTestCase {
    func testAChatMountedWhileVisibleAppears() {
        var gate = ChatSeenGate()
        XCTAssertEqual(gate.chatMounted(nil), [.appeared(botId: nil)])
        XCTAssertEqual(gate.chatUnmounted(nil), [.disappeared(botId: nil)])
    }

    func testHidingClearsTheChatAndShowingSetsItAgain() {
        var gate = ChatSeenGate()
        _ = gate.chatMounted("bot")
        XCTAssertEqual(gate.windowVisibility(false), [.disappeared(botId: "bot")])
        XCTAssertEqual(gate.windowVisibility(false), [])
        XCTAssertEqual(gate.windowVisibility(true), [.appeared(botId: "bot")])
    }

    func testSelectionChangedWhileHiddenMarksNothingUntilShown() {
        var gate = ChatSeenGate()
        _ = gate.chatMounted(nil)
        _ = gate.windowVisibility(false)
        XCTAssertEqual(gate.chatUnmounted(nil), [])
        XCTAssertEqual(gate.chatMounted("bot"), [])
        XCTAssertEqual(gate.windowVisibility(true), [.appeared(botId: "bot")])
    }

    func testShowingWithoutAChatDoesNothing() {
        var gate = ChatSeenGate()
        _ = gate.windowVisibility(false)
        XCTAssertEqual(gate.windowVisibility(true), [])
    }

    func testAnEarlierChatLeavingKeepsTheLaterOneMounted() {
        var gate = ChatSeenGate()
        _ = gate.chatMounted(nil)
        _ = gate.chatMounted("bot")
        _ = gate.chatUnmounted(nil)
        XCTAssertEqual(gate.windowVisibility(false), [.disappeared(botId: "bot")])
    }
}
