import AlfredAppCore
import AlfredKit
import XCTest

/// Records what the app asks of the system for notifications.
@MainActor
private final class RecordingPushSystem: PushSystem {
    private(set) var calls: [String] = []
    func requestAuthorization() { calls.append("authorize") }
    func registerForRemoteNotifications() { calls.append("register") }
    func unregisterForRemoteNotifications() { calls.append("unregister") }
    func authorization() async -> NotificationAuthorization { .notDetermined }
    func openNotificationSettings() {}
}

@MainActor
final class MacLaunchTests: XCTestCase {
    private func credentials() throws -> Credentials {
        let json = """
        {"version":1,"server":"http://127.0.0.1:1","access":{"clientId":"id","clientSecret":"secret"},"device":{"id":"d1","token":"token"}}
        """
        return Credentials(pairing: try JSONDecoder().decode(Pairing.self, from: Data(json.utf8)))
    }

    func testLaunchWhilePairedAsksForPermissionAndAToken() throws {
        let system = RecordingPushSystem()
        let model = AppModel(
            store: InMemoryCredentialStore(try credentials()), push: system, pushEnvironment: .development, pushApp: .mac
        )
        defer { model.background() }
        XCTAssertTrue(model.isPaired)
        MacLaunch.start(model)
        XCTAssertEqual(system.calls, ["authorize", "register"])
    }

    func testLaunchWhileUnpairedAsksForNothing() {
        let system = RecordingPushSystem()
        let model = AppModel(store: InMemoryCredentialStore(), push: system, pushEnvironment: .development, pushApp: .mac)
        defer { model.background() }
        MacLaunch.start(model)
        XCTAssertEqual(system.calls, [])
    }

    func testTheModelsTabFollowsTheSidebar() {
        XCTAssertEqual(SidebarItem.alfred.tab, .chat)
        XCTAssertEqual(SidebarItem.chat("b0").tab, .chat)
        XCTAssertEqual(SidebarItem.tasks.tab, .tasks)
        XCTAssertEqual(SidebarItem.documents.tab, .documents)
    }
}

final class RevealProgressTests: XCTestCase {
    func testAnInvisibleRowIsScrolledToAtEveryCheck() {
        var progress = RevealProgress()
        XCTAssertEqual(progress.next(rowVisible: false), .scroll)
        XCTAssertEqual(progress.next(rowVisible: false), .scroll)
    }

    func testTheRequestIsDoneWhenTheRowIsSeenTwiceInARow() {
        var progress = RevealProgress()
        XCTAssertEqual(progress.next(rowVisible: false), .scroll)
        XCTAssertEqual(progress.next(rowVisible: true), .wait)
        XCTAssertFalse(progress.rowWasSeen)
        XCTAssertEqual(progress.next(rowVisible: true), .done)
        XCTAssertTrue(progress.rowWasSeen)
    }

    func testARowSeenOnceThenLostStartsOver() {
        var progress = RevealProgress()
        XCTAssertEqual(progress.next(rowVisible: true), .wait)
        XCTAssertEqual(progress.next(rowVisible: false), .scroll)
        XCTAssertEqual(progress.next(rowVisible: true), .wait)
        XCTAssertEqual(progress.next(rowVisible: true), .done)
    }

    func testARowThatNeverShowsIsGivenUpOnAfterTheTries() {
        var progress = RevealProgress()
        for _ in 0..<RevealProgress.attempts {
            XCTAssertEqual(progress.next(rowVisible: false), .scroll)
        }
        XCTAssertEqual(progress.next(rowVisible: false), .done)
        XCTAssertFalse(progress.rowWasSeen, "a row that never showed is not marked")
    }

    func testTheListFollowsAfterTheRevealOnlyNearItsEnd() {
        var following = ChatFollowing()
        following.revealFinished(isNearEnd: false)
        XCTAssertFalse(following.follows)
        following.revealFinished(isNearEnd: true)
        XCTAssertTrue(following.follows)
    }
}
