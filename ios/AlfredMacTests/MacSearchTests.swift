import AlfredKit
import XCTest

final class MacSearchTests: XCTestCase {
    private let ids = ChatSelection.chatIds(botIds: ["b0", "b1"])

    func testAResultOpensItsChatInTheSidebar() {
        XCTAssertEqual(MacSearch.item(forChat: "b1", chatIds: ids), .chat("b1"))
        XCTAssertEqual(MacSearch.item(forChat: Bot.alfredId, chatIds: ids), .alfred)
    }

    func testAResultOfABotThatHasGoneOpensNothing() {
        XCTAssertNil(MacSearch.item(forChat: "gone", chatIds: ids))
        XCTAssertNil(MacSearch.item(forChat: "b0", chatIds: [Bot.alfredId]))
    }

    func testOnlyAQueryWithAWordIsASearch() {
        XCTAssertFalse(MacSearch.isSearching(""))
        XCTAssertFalse(MacSearch.isSearching("  \n\t"))
        XCTAssertTrue(MacSearch.isSearching("咖啡"))
        XCTAssertTrue(MacSearch.isSearching(" a "))
    }

    func testReturnChoosesTheHighlightedResultOnlyWhileItIsListed() {
        let listed = ["alfred/m-1", "b0/m-2"]
        XCTAssertEqual(MacSearch.chosen(highlighted: "b0/m-2", listed: listed), "b0/m-2")
        XCTAssertNil(MacSearch.chosen(highlighted: "b0/m-9", listed: listed), "the result went with a new query")
        XCTAssertNil(MacSearch.chosen(highlighted: nil, listed: listed))
    }
}
