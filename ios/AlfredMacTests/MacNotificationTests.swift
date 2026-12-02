import AlfredAppCore
import AlfredKit
import UserNotifications
import XCTest

final class MacNotificationTests: XCTestCase {
    func testABannerWithSoundShowsUnlessTheChatIsOnScreen() {
        XCTAssertEqual(MacNotifications.presentation(chatVisible: false), [.banner, .sound])
        XCTAssertEqual(MacNotifications.presentation(chatVisible: true), [])
    }

    func testAClickOpensTheBotsChatOrAlfreds() {
        XCTAssertEqual(MacNotifications.item(for: NotificationTarget(eventId: 4, runId: nil, botId: "b0")), .chat("b0"))
        XCTAssertEqual(MacNotifications.item(for: NotificationTarget(eventId: 4, runId: nil)), .alfred)
        XCTAssertEqual(MacNotifications.item(for: NotificationTarget(userInfo: ["botId": "alfred"])), .alfred)
        XCTAssertEqual(MacNotifications.item(for: NotificationTarget(userInfo: ["botId": "b1", "eventId": 9])), .chat("b1"))
    }

    func testASelectedListOrAHiddenWindowShowsTheBanner() {
        for selected in [SidebarItem.tasks, .documents] {
            XCTAssertFalse(visible("alfred", selected: selected))
        }
        XCTAssertFalse(visible("alfred", selected: .alfred, windowVisible: false), "a hidden or minimized window")
        XCTAssertFalse(visible("alfred", selected: .alfred, modelAllows: false), "the app is not active")
    }

    func testTheSelectedChatOfAVisibleWindowSuppressesItsBannerOnly() {
        XCTAssertTrue(visible(Bot.alfredId, selected: .alfred))
        XCTAssertTrue(visible("b0", selected: .chat("b0")))
        XCTAssertFalse(visible("b0", selected: .alfred), "another chat is on screen")
        XCTAssertFalse(visible(Bot.alfredId, selected: .chat("b0")))
    }

    private func visible(
        _ chatId: String, selected: SidebarItem, windowVisible: Bool = true, modelAllows: Bool = true
    ) -> Bool {
        MacNotifications.chatVisible(chatId: chatId, selected: selected, windowVisible: windowVisible, modelAllows: modelAllows)
    }
}
