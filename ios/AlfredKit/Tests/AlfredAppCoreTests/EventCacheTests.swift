import AlfredKit
import XCTest

@testable import AlfredAppCore

/// The event cache file on its own: a write that expects lines before it never recreates a file that went missing, and
/// a write after a clear still creates the file.
@MainActor
final class EventCacheTests: XCTestCase {
    private var directory: URL!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appending(path: "event-cache-file-\(UUID().uuidString)", directoryHint: .isDirectory)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private var file: URL { directory.appending(path: "events.jsonl") }

    /// A cache over the test's file whose writes land at once.
    private func cache() -> EventCache {
        EventCache(file: file, writer: { $0() })
    }

    private func frame(_ id: Int64) -> StoredFrame {
        StoredFrame(id: id, text: #"{"id":\#(id),"type":"noop"}"#)
    }

    func testAWriteThatExpectsLinesDoesNotRecreateAMissingFile() throws {
        let first = cache()
        first.append([frame(1), frame(2)])
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "\(frame(1).text)\n\(frame(2).text)\n")

        try FileManager.default.removeItem(at: file)
        first.append([frame(3)])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "the write for frame 3 writes nothing")

        let second = cache()
        XCTAssertEqual(second.load().count, 0, "a fresh cache on the same file loads no lines")
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))

        first.append([frame(4)])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), "a further append of the first cache writes nothing either")
    }

    func testAnAppendAfterClearCreatesTheFile() throws {
        let cache = cache()
        cache.append([frame(1)])
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))

        cache.clear()
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))

        cache.append([frame(5)])
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "\(frame(5).text)\n")
    }
}
