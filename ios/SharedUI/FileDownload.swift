import AlfredAppCore
import AlfredKit
import Foundation
import Observation

/// The files fetched from the workspace for a viewer. `AlfredClient.file(path:version:)` saves each to a folder of its
/// own under the temporary directory; the download removes the folders it made when it goes away.
///
/// A file at a version never changes, so it is fetched once and kept by path and version: two versions of one path never
/// share a file, and a version the viewer comes back to is not fetched again. A file without a version is the live one,
/// which may have changed, so it is fetched every time it is asked for and replaces the one before it.
///
/// With a `FileCache` a file at a version is kept on disk, past this download and the app, and what the cache holds is
/// not removed here; the live file never comes from it. While a version is on its way, the cache may hold an earlier
/// version of the same document: that shows (`isStale`) until the new one replaces it.
@MainActor
@Observable
final class FileDownload {
    /// A file as it is asked for: its workspace path, and the version of it (`nil` for the file as it is now).
    struct Key: Hashable {
        let path: String
        let version: String?
    }

    enum State: Equatable {
        case loading
        case loaded(URL)
        /// Why the download failed.
        case failed(String)
    }

    private(set) var state = State.loading
    /// The file `state` is about.
    private(set) var key: Key?
    /// The version of the file `state` shows: `key`'s once it is loaded, an earlier one while that is on its way.
    private(set) var shownVersion: String?
    /// Whether `state` shows an earlier version of the document than `key` names, until that arrives.
    private(set) var isStale = false
    /// Changes whenever `state` shows another file, except when a newer version of the same document replaces the
    /// stale one it showed: a view that keeps its identity across that keeps its scroll position.
    private(set) var generation = 0
    @ObservationIgnored private var files: [Key: URL] = [:]

    init() {}

    /// The downloaded file, once `state` is loaded.
    var loadedURL: URL? {
        if case let .loaded(url) = state { url } else { nil }
    }

    /// Makes the file `state`, unless it already is: a screen that comes back does not fetch again.
    func ensureLoaded(path: String, version: String? = nil, using client: AlfredClient?, cache: FileCache? = nil) async {
        if key == Key(path: path, version: version), case .loaded = state, !isStale { return }
        await load(path: path, version: version, using: client, cache: cache)
    }

    /// Makes the file `state`, fetching it unless it is a version this download already holds.
    func load(path: String, version: String? = nil, using client: AlfredClient?, cache: FileCache? = nil) async {
        let wanted = Key(path: path, version: version)
        key = wanted
        if let version, let held = cache?.file(path: path, version: version) {
            show(held, version: version, stale: false, replacingStale: false)
        } else if let stale = cache?.staleFile(path: path, notVersion: version) {
            // The file already on screen stays the same view: it keeps its scroll position until the refresh arrives.
            show(stale.url, version: stale.version, stale: true, replacingStale: loadedURL == stale.url)
        } else {
            state = .loading
            shownVersion = nil
            isStale = false
            generation += 1
        }
        do {
            let url = try await file(path: path, version: version, using: client, cache: cache)
            // A newer request replaced this one while the file was on its way.
            guard key == wanted else { return }
            show(url, version: version, stale: false, replacingStale: isStale)
        } catch where LoadFailure.isCancellation(error) {
            // The screen went away. It loads again when it comes back.
            return
        } catch {
            guard key == wanted else { return }
            // An earlier version that is on screen stays: a document opens without the server.
            if !isStale { state = .failed(LoadFailure.message(for: error)) }
        }
    }

    private func show(_ url: URL, version: String?, stale: Bool, replacingStale: Bool) {
        state = .loaded(url)
        shownVersion = version
        isStale = stale
        if !replacingStale { generation += 1 }
    }

    /// The file at a path and version, on disk. It does not change `state`: a viewer uses it for the version it compares with.
    func file(path: String, version: String? = nil, using client: AlfredClient?, cache: FileCache? = nil) async throws -> URL {
        let wanted = Key(path: path, version: version)
        if version != nil, let held = files[wanted], FileManager.default.fileExists(atPath: held.path) {
            return held
        }
        if let version, let cached = cache?.file(path: path, version: version) {
            return cached
        }
        guard let client else { throw NoClient() }
        let url: URL
        if let cache {
            url = try await cache.file(path: path, version: version, using: client)
            // A file the cache kept is the cache's, not this download's to remove.
            if version != nil, url.path.hasPrefix(cache.directory.path) { return url }
        } else {
            url = try await client.file(path: path, version: version)
        }
        if version != nil, let held = files[wanted], FileManager.default.fileExists(atPath: held.path) {
            // The same version arrived twice at once; keep the first.
            remove(folderOf: url)
            return held
        }
        if let replaced = files[wanted] {
            remove(folderOf: replaced)
        }
        files[wanted] = url
        return url
    }

    private struct NoClient: LocalizedError {
        var errorDescription: String? { LoadFailure.unpaired }
    }

    private func remove(folderOf file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    isolated deinit {
        for url in files.values {
            remove(folderOf: url)
        }
    }
}
