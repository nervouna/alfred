import AlfredKit
import Foundation
import Synchronization

/// The stored events the app has applied, kept in the Caches directory so that a cold launch shows the chats at once and
/// asks the server only for what came since.
///
/// One file, one event per line: the frame's text as the server sent it, in id order, with no gap between the first line
/// and the last. Frames this build cannot decode are kept like the others, for a later build to decode. Writes go to
/// the disk off the main actor, in the order they were asked for.
///
/// A clear (the pairing is gone, or the server's log is not the one the file was built from) removes the file before it
/// returns, and a write asked for before it is dropped, even one already on its way (`generation`).
///
/// A file that cannot be read is removed; a damaged one keeps the lines before the first that is not a whole event with
/// an id above the line before it, and is cut back to them. A write that fails stops the writes of this launch, so a
/// line is never missing between two others: the next launch keeps what was written and the stream brings the rest. A
/// frame that cannot be a line (its text holds a line feed, or its JSON names another id) stops the writes the same way.
/// A file that disappears while the app runs stops them too, when the write expects lines before it: it is never
/// recreated from the later lines alone.
@MainActor
public final class EventCache {
    /// A line of the file: the frame, and its event when this build can decode it.
    public struct Line {
        public let frame: StoredFrame
        public let event: StreamEvent?
    }

    /// Where a write runs: the default is a serial queue of the cache's own.
    public typealias Writer = @Sendable (@escaping @Sendable () -> Void) -> Void

    private struct State {
        /// Counts the clears: a write asked for before one belongs to a file that is gone.
        var generation = 0
        /// A write failed: nothing more is written until the next launch.
        var isBroken = false
    }

    /// The state the writes and the clears share, under one lock with the file itself.
    private final class Shared: Sendable {
        let state = Mutex(State())
    }

    public let file: URL
    private let writer: Writer
    private let shared = Shared()
    /// The id of the last line written or asked for: a frame at or below it is not written again.
    public private(set) var lastId: Int64 = 0
    /// A frame could not be written as a line: nothing after it is written until the next launch or clear.
    private var isStopped = false

    public init(file: URL, writer: Writer? = nil) {
        self.file = file
        if let writer {
            self.writer = writer
        } else {
            let queue = DispatchQueue(label: "alfred.event-cache")
            self.writer = { queue.async(execute: $0) }
        }
    }

    /// The app's cache: `Alfred/Events/events.jsonl` in the Caches directory, beside the file cache's folder.
    public static func standard() -> EventCache? {
        guard let caches = try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else {
            return nil
        }
        let folder = caches.appending(path: "Alfred", directoryHint: .isDirectory).appending(path: "Events", directoryHint: .isDirectory)
        return EventCache(file: folder.appending(path: "events.jsonl"))
    }

    /// Reads the file: its whole lines, in order. A damaged file is cut back to them, an unreadable one removed.
    public func load() -> [Line] {
        let fileManager = FileManager.default
        guard fileManager.fileExists(atPath: file.path) else {
            lastId = 0
            return []
        }
        guard let data = try? Data(contentsOf: file) else {
            try? fileManager.removeItem(at: file)
            lastId = 0
            return []
        }
        var lines: [Line] = []
        var validBytes = 0
        var start = data.startIndex
        let newline = UInt8(ascii: "\n")
        while let end = data[start...].firstIndex(of: newline) {
            guard let line = Self.line(data[start..<end], after: lines.last?.frame.id ?? 0) else { break }
            lines.append(line)
            start = end + 1
            validBytes = start - data.startIndex
        }
        if validBytes < data.count {
            // A line cut short by a kill, or damage: keep what came before it, so that later lines follow a whole one.
            cut(to: validBytes)
        }
        lastId = lines.last?.frame.id ?? 0
        return lines
    }

    /// Appends the frames after the last line, in order. A frame at or below the last line's id is already there.
    public func append(_ frames: [StoredFrame]) {
        guard !isStopped else { return }
        var text = ""
        var last = lastId
        for frame in frames where frame.id > last {
            guard Self.isLine(frame) else {
                // A frame that cannot be a line would leave a hole after it: keep what came before and write no more.
                isStopped = true
                break
            }
            text += frame.text
            text += "\n"
            last = frame.id
        }
        guard last > lastId else { return }
        // Lines before these are expected to be in the file: when it has gone, it must not be recreated from these alone.
        let expectsLines = lastId > 0
        lastId = last
        let began = shared.state.withLock { $0.generation }
        let data = Data(text.utf8)
        let file = file
        let shared = shared
        writer {
            shared.state.withLock { current in
                guard current.generation == began, !current.isBroken else { return }
                do {
                    if expectsLines, !FileManager.default.fileExists(atPath: file.path) {
                        throw CocoaError(.fileNoSuchFile)
                    }
                    try Self.write(data, to: file)
                } catch {
                    current.isBroken = true
                }
            }
        }
    }

    /// Removes the file, and drops every write asked for before.
    public func clear() {
        lastId = 0
        isStopped = false
        shared.state.withLock { current in
            current.generation += 1
            current.isBroken = false
            try? FileManager.default.removeItem(at: file)
        }
    }

    // MARK: Inside

    /// A line of the file, when it is a JSON object with an integer id above `previous`.
    private static func line(_ bytes: Data, after previous: Int64) -> Line? {
        let data = Data(bytes)
        let event = try? JSONDecoder().decode(StreamEvent.self, from: data)
        let id: Int64
        if case let .event(stored) = event {
            id = stored.id
        } else if let found = try? JSONDecoder().decode(Identified.self, from: data) {
            id = found.id
        } else {
            return nil
        }
        guard id > previous, let text = String(data: data, encoding: .utf8) else { return nil }
        let decoded: StreamEvent? = if case .event = event { event } else { nil }
        return Line(frame: StoredFrame(id: id, text: text), event: decoded)
    }

    /// Whether a frame can be a line: text without the line feed that ends a line (other line separators, which JSON
    /// leaves raw, are fine), whose JSON names the frame's id, so that it reads back the same.
    private static func isLine(_ frame: StoredFrame) -> Bool {
        guard !frame.text.utf8.contains(UInt8(ascii: "\n")),
              let found = try? JSONDecoder().decode(Identified.self, from: Data(frame.text.utf8))
        else { return false }
        return found.id == frame.id
    }

    private struct Identified: Decodable {
        let id: Int64
    }

    private nonisolated static func write(_ data: Data, to file: URL) throws {
        let fileManager = FileManager.default
        if !fileManager.fileExists(atPath: file.path) {
            try fileManager.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard fileManager.createFile(atPath: file.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
        }
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
    }

    private func cut(to length: Int) {
        shared.state.withLock { _ in
            guard length > 0, let handle = try? FileHandle(forWritingTo: file) else {
                try? FileManager.default.removeItem(at: file)
                return
            }
            defer { try? handle.close() }
            do {
                try handle.truncate(atOffset: UInt64(length))
            } catch {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }
}
