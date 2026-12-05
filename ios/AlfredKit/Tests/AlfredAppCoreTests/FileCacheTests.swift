import AlfredKit
import XCTest

@testable import AlfredAppCore

/// The files kept on disk: found again by path and version, also by a new cache over the same folder, held to a bound,
/// never serving the live file, and removed when the app is unpaired.
@MainActor
final class FileCacheTests: XCTestCase {
    private let v1 = TestData.commit(1)
    private let v2 = TestData.commit(2)
    private var clock = Date(timeIntervalSince1970: 1_000_000)

    private func makeFolder() -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: "file-cache-" + UUID().uuidString, directoryHint: .isDirectory)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder
    }

    private func makeCache(in folder: URL? = nil, maxBytes: Int64 = FileCache.maxBytes) -> FileCache {
        FileCache(directory: folder ?? makeFolder(), maxBytes: maxBytes, now: { [unowned self] in
            clock.addTimeInterval(1)
            return clock
        })
    }

    /// A downloaded file as `AlfredClient.file` leaves it: a folder of its own under the temporary directory.
    private func download(_ name: String, bytes: Int) throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appending(path: name)
        try Data(repeating: 0x61, count: bytes).write(to: url)
        return url
    }

    private func makeClient(_ handler: @escaping @Sendable (URLRequest) -> StubReply) throws -> (AlfredClient, StubServer) {
        let server = StubServer(handler: handler)
        addTeardownBlock { @MainActor in withExtendedLifetime(server) {} }
        return (AlfredClient(credentials: try server.credentials(), session: server.session), server)
    }

    // MARK: Hit and miss

    func testAStoredFileIsFoundByPathAndVersion() throws {
        let cache = makeCache()
        XCTAssertNil(cache.file(path: "reports/a.md", version: v1), "nothing is kept before it is stored")

        let kept = try XCTUnwrap(cache.store(try download("a.md", bytes: 10), path: "reports/a.md", version: v1))

        XCTAssertEqual(kept.lastPathComponent, "a.md", "the file keeps its name")
        XCTAssertEqual(cache.file(path: "reports/a.md", version: v1), kept)
        XCTAssertNil(cache.file(path: "reports/a.md", version: v2), "another version of the path is a miss")
        XCTAssertNil(cache.file(path: "reports/b.md", version: v1), "another path at the version is a miss")
    }

    func testTheFileSurvivesANewCacheOverTheSameFolder() throws {
        let folder = makeFolder()
        let first = makeCache(in: folder)
        first.store(try download("a.md", bytes: 10), path: "a.md", version: v1)
        first.recordCurrent(documentId: "aaaaaa", path: "a.md", version: v1)

        let second = makeCache(in: folder)

        let kept = try XCTUnwrap(second.file(path: "a.md", version: v1))
        XCTAssertEqual(try Data(contentsOf: kept).count, 10)
        XCTAssertEqual(second.lastKnown(documentId: "aaaaaa"), FileCache.Known(path: "a.md", version: v1))
    }

    func testAFileTheSystemRemovedIsAMiss() throws {
        let cache = makeCache()
        let kept = try XCTUnwrap(cache.store(try download("a.md", bytes: 10), path: "a.md", version: v1))
        try FileManager.default.removeItem(at: kept)

        XCTAssertNil(cache.file(path: "a.md", version: v1))
    }

    func testAFileIsMovedIntoTheCacheAndItsDownloadFolderGoes() throws {
        let cache = makeCache()
        let downloaded = try download("a.md", bytes: 10)

        cache.store(downloaded, path: "a.md", version: v1)

        XCTAssertFalse(FileManager.default.fileExists(atPath: downloaded.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: downloaded.deletingLastPathComponent().path))
    }

    // MARK: The bound

    func testTheFilesUsedLongestAgoGoWhenTheCacheIsOverItsBound() throws {
        let cache = makeCache(maxBytes: 100)
        cache.store(try download("a.md", bytes: 40), path: "a.md", version: v1)
        cache.store(try download("b.md", bytes: 40), path: "b.md", version: v1)
        // a is used again, so b is the oldest.
        XCTAssertNotNil(cache.file(path: "a.md", version: v1))

        cache.store(try download("c.md", bytes: 40), path: "c.md", version: v1)

        XCTAssertNil(cache.file(path: "b.md", version: v1), "the file used longest ago is removed first")
        XCTAssertNotNil(cache.file(path: "a.md", version: v1))
        XCTAssertNotNil(cache.file(path: "c.md", version: v1))
        XCTAssertLessThanOrEqual(cache.totalSize, 100)
    }

    func testAHeldFileIsNotEvictedAndIsEvictableOnceReleased() throws {
        let cache = makeCache(maxBytes: 100)
        cache.store(try download("a.md", bytes: 40), path: "a.md", version: v1)
        cache.hold(path: "a.md", version: v1)
        cache.store(try download("b.md", bytes: 40), path: "b.md", version: v1)

        cache.store(try download("c.md", bytes: 40), path: "c.md", version: v1)

        XCTAssertNotNil(cache.file(path: "a.md", version: v1), "a file a screen holds is not evicted, though it is the oldest")
        XCTAssertNil(cache.file(path: "b.md", version: v1), "the oldest file nobody holds goes instead")
        XCTAssertNotNil(cache.file(path: "c.md", version: v1))

        cache.release(path: "a.md", version: v1)
        cache.store(try download("d.md", bytes: 40), path: "d.md", version: v1)

        XCTAssertNil(cache.file(path: "a.md", version: v1), "released, it is the oldest again")
        XCTAssertNotNil(cache.file(path: "d.md", version: v1))
    }

    func testReleasingTheLastHoldTrimsACacheTheHoldKeptOverItsBound() throws {
        let folder = makeFolder()
        let cache = makeCache(in: folder, maxBytes: 100)
        cache.store(try download("a.md", bytes: 60), path: "a.md", version: v1)
        cache.hold(path: "a.md", version: v1)
        cache.hold(path: "a.md", version: v1)
        cache.store(try download("b.md", bytes: 60), path: "b.md", version: v1)
        XCTAssertEqual(cache.totalSize, 120, "held, the older file stays though the cache is over its bound")

        cache.release(path: "a.md", version: v1)
        XCTAssertEqual(cache.totalSize, 120, "another hold remains")

        cache.release(path: "a.md", version: v1)
        XCTAssertEqual(cache.totalSize, 60, "the last release trims the cache to its bound")
        XCTAssertNotNil(cache.file(path: "b.md", version: v1))
        XCTAssertEqual(makeCache(in: folder, maxBytes: 100).totalSize, 60, "the trimmed index is saved")
    }

    func testACacheLeftOverItsBoundIsTrimmedWhenItOpens() throws {
        let folder = makeFolder()
        let cache = makeCache(in: folder, maxBytes: 100)
        cache.store(try download("a.md", bytes: 60), path: "a.md", version: v1)
        cache.hold(path: "a.md", version: v1)
        cache.store(try download("b.md", bytes: 60), path: "b.md", version: v1)

        // The app ends while the hold is on: nobody holds anything in the next launch.
        let reopened = makeCache(in: folder, maxBytes: 100)

        XCTAssertEqual(reopened.totalSize, 60)
        XCTAssertNotNil(reopened.file(path: "b.md", version: v1))
    }

    func testAFileOverTheBoundAloneIsNotKept() throws {
        let cache = makeCache(maxBytes: 100)
        let downloaded = try download("big.pdf", bytes: 101)

        XCTAssertNil(cache.store(downloaded, path: "big.pdf", version: v1))

        XCTAssertNil(cache.file(path: "big.pdf", version: v1))
        XCTAssertTrue(FileManager.default.fileExists(atPath: downloaded.path), "the download is left to the caller")
    }

    func testTheBoundIsTwoHundredMegabytes() {
        XCTAssertEqual(FileCache.maxBytes, 200 * 1024 * 1024)
    }

    func testFilesTheIndexDoesNotKnowAreSweptWhenTheCacheOpens() throws {
        let folder = makeFolder()
        let stray = folder.appending(path: "stray", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: stray, withIntermediateDirectories: true)
        try Data(count: 5).write(to: stray.appending(path: "x"))

        _ = makeCache(in: folder)

        XCTAssertFalse(FileManager.default.fileExists(atPath: stray.path))
    }

    // MARK: Fetching

    func testAVersionIsDownloadedOnceAndThenServedFromTheCache() async throws {
        let cache = makeCache()
        let (client, server) = try makeClient { _ in StubReply(chunks: [Data("# 文档\n".utf8)]) }

        let first = try await cache.file(path: "reports/a.md", version: v1, using: client)
        let second = try await cache.file(path: "reports/a.md", version: v1, using: client)

        XCTAssertEqual(first, second)
        XCTAssertEqual(try Data(contentsOf: second), Data("# 文档\n".utf8))
        XCTAssertEqual(server.requests(to: "/api/files/reports/a.md").count, 1, "the second open reads the disk")
        XCTAssertTrue(first.path.hasPrefix(cache.directory.path), "the file is in the cache")
    }

    func testANewVersionIsFetchedAndTheOldOneStaysUntilTheBoundTakesIt() async throws {
        let cache = makeCache()
        let (client, server) = try makeClient { request in
            StubReply(chunks: [Data((request.url?.query ?? "").utf8)])
        }

        let old = try await cache.file(path: "a.md", version: v1, using: client)
        let new = try await cache.file(path: "a.md", version: v2, using: client)

        XCTAssertNotEqual(old, new)
        XCTAssertEqual(server.requests(to: "/api/files/a.md").count, 2)
        XCTAssertEqual(try String(contentsOf: old, encoding: .utf8), "version=" + v1)
        XCTAssertEqual(try String(contentsOf: new, encoding: .utf8), "version=" + v2)
    }

    func testTheLiveFileIsFetchedEveryTimeAndNeverKept() async throws {
        let cache = makeCache()
        let (client, server) = try makeClient { _ in StubReply(chunks: [Data("live".utf8)]) }

        let first = try await cache.file(path: "a.md", version: nil, using: client)
        let second = try await cache.file(path: "a.md", version: nil, using: client)
        defer {
            try? FileManager.default.removeItem(at: first.deletingLastPathComponent())
            try? FileManager.default.removeItem(at: second.deletingLastPathComponent())
        }

        XCTAssertEqual(server.requests(to: "/api/files/a.md").count, 2)
        XCTAssertFalse(first.path.hasPrefix(cache.directory.path))
        XCTAssertEqual(cache.totalSize, 0)
    }

    func testAFailedDownloadKeepsNothing() async throws {
        let cache = makeCache()
        let (client, _) = try makeClient { _ in StubReply(status: 404) }

        do {
            _ = try await cache.file(path: "a.md", version: v1, using: client)
            XCTFail("a 404 is an error")
        } catch {}

        XCTAssertNil(cache.file(path: "a.md", version: v1))
    }

    // MARK: A version change

    func testAnEarlierVersionOfTheDocumentIsWhatShowsWhileTheNewOneIsOnItsWay() throws {
        let cache = makeCache()
        cache.store(try download("a.md", bytes: 10), path: "a.md", version: v1)
        cache.recordCurrent(documentId: "aaaaaa", path: "a.md", version: v1)

        let stale = try XCTUnwrap(cache.staleFile(path: "a.md", notVersion: v2))
        XCTAssertEqual(stale.version, v1)
        XCTAssertEqual(cache.file(path: "a.md", version: v1), stale.url)
        XCTAssertNil(cache.staleFile(path: "a.md", notVersion: v1), "the version asked for is not stale")
        XCTAssertNil(cache.staleFile(path: "other.md", notVersion: v2))
    }

    func testTheLastKnownVersionFollowsTheDocumentAndNeedsItsFile() throws {
        let cache = makeCache()
        cache.store(try download("a.md", bytes: 10), path: "a.md", version: v1)
        cache.recordCurrent(documentId: "aaaaaa", path: "a.md", version: v1)
        XCTAssertEqual(cache.lastKnown(documentId: "aaaaaa")?.version, v1)

        // v2 is current but its file was never kept: the document has nothing to open on.
        cache.recordCurrent(documentId: "aaaaaa", path: "a.md", version: v2)
        XCTAssertNil(cache.lastKnown(documentId: "aaaaaa"))
        cache.store(try download("a.md", bytes: 12), path: "a.md", version: v2)
        XCTAssertEqual(cache.lastKnown(documentId: "aaaaaa")?.version, v2)
        XCTAssertNil(cache.lastKnown(documentId: "bbbbbb"))
    }

    // MARK: Unpairing

    func testClearRemovesEveryFileAndWhatWasKnown() throws {
        let folder = makeFolder()
        let cache = makeCache(in: folder)
        cache.store(try download("a.md", bytes: 10), path: "a.md", version: v1)
        cache.recordCurrent(documentId: "aaaaaa", path: "a.md", version: v1)

        cache.clear()

        XCTAssertNil(cache.file(path: "a.md", version: v1))
        XCTAssertNil(cache.lastKnown(documentId: "aaaaaa"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
        XCTAssertNil(makeCache(in: folder).file(path: "a.md", version: v1), "nothing comes back on the next launch")
        // It keeps working after a clear.
        XCTAssertNotNil(cache.store(try download("b.md", bytes: 10), path: "b.md", version: v1))
    }

    func testADownloadThatFinishesAfterAClearIsNotKept() async throws {
        let folder = makeFolder()
        let cache = makeCache(in: folder)
        let (client, server) = try makeClient { _ in StubReply(chunks: [Data("old pairing".utf8)], delay: 0.3) }

        let pending = Task { @MainActor in try await cache.file(path: "a.md", version: v1, using: client) }
        for _ in 0..<100 where server.requests(to: "/api/files/a.md").isEmpty {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(server.requests(to: "/api/files/a.md").count, 1, "the download is on its way")
        cache.clear()

        do {
            _ = try await pending.value
            XCTFail("a download of a pairing that is gone is not handed on")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        XCTAssertNil(cache.file(path: "a.md", version: v1))
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path), "nothing of the old pairing is on disk")
        // The cache keeps working for the next pairing.
        XCTAssertNotNil(cache.store(try download("b.md", bytes: 10), path: "b.md", version: v1))
    }

    func testUnpairingTheModelClearsTheCache() async throws {
        let cache = makeCache()
        cache.store(try download("a.md", bytes: 10), path: "a.md", version: v1)
        let server = StubServer { request in
            request.url?.path == "/api/events" ? .stream() : StubReply(status: 404)
        }
        let model = AppModel(store: InMemoryCredentialStore(try server.credentials()), session: server.session, fileCache: cache)
        addTeardownBlock { @MainActor in withExtendedLifetime(server) {} }
        XCTAssertNotNil(cache.file(path: "a.md", version: v1))

        model.unpair()

        XCTAssertNil(cache.file(path: "a.md", version: v1))
        XCTAssertFalse(FileManager.default.fileExists(atPath: cache.directory.path))
    }
}
