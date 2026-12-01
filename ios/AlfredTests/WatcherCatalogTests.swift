import AlfredKit
import XCTest

@testable import Alfred

final class WatcherCatalogTests: XCTestCase {
    private func catalog(_ watchers: [[String: Any]]) throws -> WatcherCatalog {
        var catalog = WatcherCatalog()
        catalog.load(try TestData.watcherList(watchers))
        return catalog
    }

    func testWatchersAreListedOldestCreatedFirst() throws {
        let catalog = try catalog([
            TestData.watcherObject("cccccc", createdAt: "2026-11-29T02:00:00.000Z"),
            TestData.watcherObject("aaaaaa", createdAt: "2026-11-27T02:00:00.000Z"),
            TestData.watcherObject("bbbbbb", createdAt: "2026-11-28T02:00:00.000Z"),
        ])
        XCTAssertEqual(catalog.all.map(\.id), ["aaaaaa", "bbbbbb", "cccccc"])
        XCTAssertTrue(catalog.hasLoaded)
        XCTAssertFalse(WatcherCatalog().hasLoaded)
    }

    func testAnOlderVersionIsIgnored() throws {
        var catalog = try catalog([TestData.watcherObject("aaaaaa", title: "新", updatedAt: "2026-11-28T10:00:00.000Z")])
        let older = TestData.watcherObject("aaaaaa", title: "旧", updatedAt: "2026-11-28T09:00:00.000Z")
        catalog.apply(try TestData.streamEvent(TestData.watcherEvent(2, watcher: older)))
        XCTAssertEqual(catalog.watcher(id: "aaaaaa")?.title, "新", "a replayed event must not undo a newer version")
    }

    func testANewerVersionReplacesTheHeldOne() throws {
        var catalog = try catalog([TestData.watcherObject("aaaaaa")])
        let paused = TestData.watcherObject("aaaaaa", status: "paused", pausedBy: "owner", updatedAt: "2026-11-28T09:00:00.000Z")
        catalog.apply(try TestData.streamEvent(TestData.watcherEvent(3, watcher: paused)))
        XCTAssertEqual(catalog.watcher(id: "aaaaaa")?.status, .paused)
    }

    func testAListThatWasReadBeforeAChangeDoesNotUndoIt() throws {
        var catalog = WatcherCatalog()
        let paused = TestData.watcherObject("aaaaaa", status: "paused", pausedBy: "owner", updatedAt: "2026-11-28T09:00:00.000Z")
        catalog.apply(try TestData.streamEvent(TestData.watcherEvent(3, watcher: paused)))
        catalog.load(try TestData.watcherList([TestData.watcherObject("aaaaaa"), TestData.watcherObject("bbbbbb")]))
        XCTAssertEqual(catalog.watcher(id: "aaaaaa")?.status, .paused)
        XCTAssertEqual(catalog.all.map(\.id), ["aaaaaa", "bbbbbb"])
    }

    func testARemovalIsNotUndoneByALaterStaleList() throws {
        var catalog = try catalog([TestData.watcherObject("aaaaaa"), TestData.watcherObject("bbbbbb", createdAt: "2026-11-28T02:00:00.000Z")])
        catalog.apply(try TestData.streamEvent(TestData.watcherRemovedEvent(4, id: "aaaaaa")))
        XCTAssertEqual(catalog.all.map(\.id), ["bbbbbb"])

        // A list that was in flight before the removal arrives afterwards, even with a newer version of the watcher.
        catalog.load(try TestData.watcherList([
            TestData.watcherObject("aaaaaa", updatedAt: "2026-11-30T00:00:00.000Z"),
            TestData.watcherObject("bbbbbb", createdAt: "2026-11-28T02:00:00.000Z"),
        ]))
        XCTAssertNil(catalog.watcher(id: "aaaaaa"))
        XCTAssertEqual(catalog.all.map(\.id), ["bbbbbb"])
        catalog.apply(try TestData.streamEvent(TestData.watcherEvent(2, watcher: TestData.watcherObject("aaaaaa"))))
        XCTAssertNil(catalog.watcher(id: "aaaaaa"), "a replayed update must not bring a removed watcher back")
    }

    func testDroppingAWatcherAheadOfItsEventKeepsItGone() throws {
        var catalog = try catalog([TestData.watcherObject("aaaaaa")])
        catalog.remove(id: "aaaaaa")
        catalog.load(try TestData.watcherList([TestData.watcherObject("aaaaaa")]))
        XCTAssertEqual(catalog.all, [])
    }

    func testWatchersAreFilteredByOwner() throws {
        let catalog = try catalog([
            TestData.watcherObject("aaaaaa", createdAt: "2026-11-27T02:00:00.000Z"),
            TestData.watcherObject("bbbbbb", botId: "alfred", createdAt: "2026-11-28T02:00:00.000Z"),
            TestData.watcherObject("cccccc", botId: "helper", createdAt: "2026-11-29T02:00:00.000Z"),
        ])
        XCTAssertEqual(catalog.watchers(ofBot: nil).map(\.id), ["aaaaaa", "bbbbbb"])
        XCTAssertEqual(catalog.watchers(ofBot: "alfred").map(\.id), ["aaaaaa", "bbbbbb"])
        XCTAssertEqual(catalog.watchers(ofBot: "helper").map(\.id), ["cccccc"])
        XCTAssertEqual(catalog.watchers(ofBot: "other"), [])
    }

    func testOtherEventsChangeNothing() throws {
        var catalog = try catalog([TestData.watcherObject("aaaaaa")])
        let before = catalog
        catalog.apply(try TestData.streamEvent(TestData.taskEvent(3, task: TestData.taskObject("tttttt"))))
        XCTAssertEqual(catalog, before)
    }

    func testTheWordsOfAStatus() throws {
        XCTAssertEqual(WatcherPresentation.statusLine(try TestData.watcher(TestData.watcherObject("a"))), "每 60 分钟")
        XCTAssertEqual(WatcherPresentation.statusLine(try TestData.watcher(TestData.watcherObject("a", status: "paused", pausedBy: "owner"))), "已暂停")
        XCTAssertEqual(WatcherPresentation.statusLine(try TestData.watcher(TestData.watcherObject("a", status: "paused", pausedBy: "failures"))), "连续失败，已暂停")
    }
}
