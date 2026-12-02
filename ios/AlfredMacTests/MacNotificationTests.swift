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
}
