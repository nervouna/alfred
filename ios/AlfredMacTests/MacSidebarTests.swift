import AlfredKit
import XCTest

final class SidebarItemTests: XCTestCase {
    private let ids = ChatSelection.chatIds(botIds: ["b0", "b1"])

    func testAChatIsAChatAndAListIsNot() {
        XCTAssertEqual(SidebarItem.chat("b0").chatId, "b0")
        XCTAssertNil(SidebarItem.tasks.chatId)
        XCTAssertNil(SidebarItem.documents.chatId)
        XCTAssertEqual(SidebarItem.alfred.chatId, Bot.alfredId)
    }

    func testAListedChatStaysSelected() {
        XCTAssertEqual(SidebarItem.chat("b1").resolved(chatIds: ids), .chat("b1"))
    }

    func testARemovedBotsChatFallsBackToAlfred() {
        XCTAssertEqual(SidebarItem.chat("gone").resolved(chatIds: ids), .alfred)
    }

    func testTheListsStaySelectedWhateverTheChats() {
        XCTAssertEqual(SidebarItem.tasks.resolved(chatIds: ids), .tasks)
        XCTAssertEqual(SidebarItem.documents.resolved(chatIds: []), .documents)
    }

    func testShortcutsSelectChatsOnly() {
        let many = (0..<11).map { "b\($0)" }
        for number in 1...ChatSelection.shortcutCount {
            XCTAssertNotNil(SidebarItem.shortcut(number, botIds: many, isPaired: true)?.chatId)
        }
        XCTAssertEqual(SidebarItem.shortcut(1, botIds: many, isPaired: true), .alfred)
        XCTAssertEqual(SidebarItem.shortcut(9, botIds: many, isPaired: true), .chat("b7"))
        XCTAssertNil(SidebarItem.shortcut(10, botIds: many, isPaired: true))
        XCTAssertNil(SidebarItem.shortcut(0, botIds: many, isPaired: true))
    }

    func testAShortcutSelectsNothingPastTheLastChatOrWithoutAPairing() {
        XCTAssertEqual(SidebarItem.shortcut(2, botIds: ["b0"], isPaired: true), .chat("b0"))
        XCTAssertNil(SidebarItem.shortcut(2, botIds: [], isPaired: true), "the bot has not come yet")
        XCTAssertNil(SidebarItem.shortcut(3, botIds: ["b0"], isPaired: true))
        XCTAssertNil(SidebarItem.shortcut(1, botIds: ["b0"], isPaired: false))
    }
}
