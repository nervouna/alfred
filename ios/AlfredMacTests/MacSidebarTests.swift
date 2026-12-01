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
        let many = ChatSelection.chatIds(botIds: (0..<11).map { "b\($0)" })
        for number in 1...ChatSelection.shortcutCount {
            XCTAssertNotNil(SidebarItem.shortcut(number, chatIds: many)?.chatId)
        }
        XCTAssertEqual(SidebarItem.shortcut(1, chatIds: many), .alfred)
        XCTAssertEqual(SidebarItem.shortcut(9, chatIds: many), .chat("b7"))
        XCTAssertNil(SidebarItem.shortcut(10, chatIds: many))
        XCTAssertNil(SidebarItem.shortcut(0, chatIds: many))
        XCTAssertNil(SidebarItem.shortcut(3, chatIds: [Bot.alfredId]))
    }
}
