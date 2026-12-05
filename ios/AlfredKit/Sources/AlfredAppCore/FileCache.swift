import AlfredKit
import Foundation

/// The files the app has downloaded from the workspace, kept in the Caches directory so that a file opened before shows
/// at once on the next open, also after the app was closed.
///
/// A file at a version (a commit id) never changes, so path + version is the key and the only thing cached: a file
/// without a version is the live one and is never kept or served from here. The cache also remembers, per document, the
/// path and version it was last known at (`recordCurrent`), so a document can open on its last known file before its
/// detail has arrived.
///
/// The folder is bounded by `maxBytes`: when a stored file takes it over, the files used longest ago are removed first.
/// The system may empty Caches at any time; a file that has gone is a miss.
@MainActor
public final class FileCache {
    /// The most bytes the cache keeps.
    public static let maxBytes: Int64 = 200 * 1024 * 1024

    struct Entry: Codable, Equatable {
        let path: String
        let version: String
        /// The folder of the file under the cache's directory.
        let folder: String
        /// The file's name, which is the last segment of `path`.
        let name: String
        let size: Int64
        var usedAt: Date
    }

    /// What was last known about a document.
    public struct Known: Equatable {
        public let path: String
        public let version: String
    }

    private struct Index: Codable {
        var entries: [String: Entry] = [:]
        var documents: [String: DocumentRef] = [:]
    }

    private struct DocumentRef: Codable {
        let path: String
        let version: String
    }

    public let directory: URL
    public let maxBytes: Int64
    private let now: () -> Date
    private var index: Index
    /// Counts the clears: a download that began before one belongs to a pairing that is gone.
    private var generation = 0
    /// How many screens hold each file (by path and version): a held file is not evicted.
    private var holds: [String: Int] = [:]

    public init(directory: URL, maxBytes: Int64 = FileCache.maxBytes, now: @escaping () -> Date = Date.init) {
        self.directory = directory
        self.maxBytes = maxBytes
        self.now = now
        index = Self.readIndex(in: directory)
        sweepOrphans()
        // Holds end with the app: a cache a hold kept over its bound is trimmed at the next start.
        if totalSize > maxBytes {
            evict(keeping: "")
            saveIndex()
        }
    }

    /// The app's cache: `Alfred/Files` in the Caches directory.
    public static func standard() -> FileCache? {
        guard let caches = try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else {
            return nil
        }
        return FileCache(directory: caches.appending(path: "Alfred", directoryHint: .isDirectory).appending(path: "Files", directoryHint: .isDirectory))
    }

    /// The cached file at a path and version, which now counts as used; `nil` for a miss.
    public func file(path: String, version: String) -> URL? {
        let id = Self.id(path: path, version: version)
        guard var entry = index.entries[id] else { return nil }
        let url = fileURL(of: entry)
        guard FileManager.default.fileExists(atPath: url.path) else {
            index.entries[id] = nil
            saveIndex()
            return nil
        }
        entry.usedAt = now()
        index.entries[id] = entry
        saveIndex()
        return url
    }

    /// Takes a downloaded file into the cache by moving it, and returns where it is now; the folder it came from is
    /// removed when it is left empty. Files used longest ago go when the cache is over its bound. A file that alone is
    /// over the bound is not kept: it stays where it was and `nil` is returned.
    @discardableResult
    public func store(_ downloaded: URL, path: String, version: String) -> URL? {
        let fileManager = FileManager.default
        guard let size = (try? fileManager.attributesOfItem(atPath: downloaded.path)[.size]) as? Int64, size <= maxBytes else {
            return nil
        }
        let id = Self.id(path: path, version: version)
        let replaced = index.entries[id]
        let entry = Entry(path: path, version: version, folder: UUID().uuidString, name: downloaded.lastPathComponent, size: size, usedAt: now())
        let folder = directory.appending(path: entry.folder, directoryHint: .isDirectory)
        let source = downloaded.deletingLastPathComponent()
        do {
            try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
            try fileManager.moveItem(at: downloaded, to: folder.appending(path: entry.name))
        } catch {
            try? fileManager.removeItem(at: folder)
            return nil
        }
        if (try? fileManager.contentsOfDirectory(atPath: source.path))?.isEmpty == true {
            try? fileManager.removeItem(at: source)
        }
        if let replaced { try? fileManager.removeItem(at: directory.appending(path: replaced.folder, directoryHint: .isDirectory)) }
        index.entries[id] = entry
        evict(keeping: id)
        saveIndex()
        return fileURL(of: entry)
    }

    /// The file at a path and version, from the cache when it is there and downloaded into it when it is not. A file
    /// without a version is the live one: it is downloaded every time, to a temporary file, and never kept here. A
    /// download too big for the bound stays a temporary file too. A download that finishes after `clear()` is removed and
    /// throws `CancellationError`.
    public func file(path: String, version: String?, using client: AlfredClient) async throws -> URL {
        guard let version else { return try await client.file(path: path, version: nil) }
        if let cached = file(path: path, version: version) { return cached }
        let began = generation
        let downloaded = try await client.file(path: path, version: version)
        guard generation == began else {
            // The pairing was cleared while the file was on its way: nothing of it is kept or handed on.
            try? FileManager.default.removeItem(at: downloaded.deletingLastPathComponent())
            throw CancellationError()
        }
        if let cached = file(path: path, version: version) {
            // The same version arrived twice at once; keep the first.
            try? FileManager.default.removeItem(at: downloaded.deletingLastPathComponent())
            return cached
        }
        return store(downloaded, path: path, version: version) ?? downloaded
    }

    /// The file a document at `path` was last known at, when its version is not `version`: what shows while `version`
    /// is on its way.
    public func staleFile(path: String, notVersion version: String?) -> (version: String, url: URL)? {
        guard let known = lastKnownVersion(of: path), known != version, let url = file(path: path, version: known) else { return nil }
        return (known, url)
    }

    /// Remembers that the document has this path and version as its current one.
    public func recordCurrent(documentId: String, path: String, version: String) {
        let ref = DocumentRef(path: path, version: version)
        guard index.documents[documentId]?.path != path || index.documents[documentId]?.version != version else { return }
        index.documents[documentId] = ref
        saveIndex()
    }

    /// The path and version the document was last known at, when its file is still cached.
    public func lastKnown(documentId: String) -> Known? {
        guard let ref = index.documents[documentId], file(path: ref.path, version: ref.version) != nil else { return nil }
        return Known(path: ref.path, version: ref.version)
    }

    /// The version a document at `path` was last known at, when its file is still cached.
    public func lastKnownVersion(of path: String) -> String? {
        for ref in index.documents.values where ref.path == path && file(path: ref.path, version: ref.version) != nil {
            return ref.version
        }
        return nil
    }

    /// The bytes the cached files take.
    var totalSize: Int64 {
        index.entries.values.reduce(0) { $0 + $1.size }
    }

    /// Keeps the file at a path and version from eviction while a screen shows it. Holds count: each `hold` needs a `release`.
    public func hold(path: String, version: String) {
        holds[Self.id(path: path, version: version), default: 0] += 1
    }

    /// Lets the file at a path and version be evicted again, once every `hold` of it is released.
    public func release(path: String, version: String) {
        let id = Self.id(path: path, version: version)
        guard let count = holds[id] else { return }
        guard count == 1 else {
            holds[id] = count - 1
            return
        }
        holds[id] = nil
        // A hold may have kept the cache over its bound while files were stored: trim it now that one less is held.
        if totalSize > maxBytes {
            evict(keeping: "")
            saveIndex()
        }
    }

    /// Removes every file and what was known: the pairing is gone.
    public func clear() {
        generation += 1
        index = Index()
        try? FileManager.default.removeItem(at: directory)
    }

    // MARK: Inside

    private func evict(keeping keptId: String) {
        var total = totalSize
        guard total > maxBytes else { return }
        let oldest = index.entries.filter { $0.key != keptId && holds[$0.key] == nil }.sorted { $0.value.usedAt < $1.value.usedAt }
        for (id, entry) in oldest {
            guard total > maxBytes else { break }
            try? FileManager.default.removeItem(at: directory.appending(path: entry.folder, directoryHint: .isDirectory))
            index.entries[id] = nil
            total -= entry.size
        }
    }

    /// Removes folders the index does not know (it was lost or never saved), so the bound holds.
    private func sweepOrphans() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return }
        let known = Set(index.entries.values.map(\.folder))
        for name in names where name != "index.json" && !known.contains(name) {
            try? FileManager.default.removeItem(at: directory.appending(path: name))
        }
    }

    private func fileURL(of entry: Entry) -> URL {
        directory.appending(path: entry.folder, directoryHint: .isDirectory).appending(path: entry.name)
    }

    private static func id(path: String, version: String) -> String {
        path + "\u{0}" + version
    }

    private var indexURL: URL { directory.appending(path: "index.json") }

    private static func readIndex(in directory: URL) -> Index {
        guard let data = try? Data(contentsOf: directory.appending(path: "index.json")),
              let index = try? JSONDecoder().decode(Index.self, from: data)
        else { return Index() }
        return index
    }

    private func saveIndex() {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try JSONEncoder().encode(index).write(to: indexURL, options: .atomic)
        } catch {
            // The files stay and the next change saves the index again.
        }
    }
}
