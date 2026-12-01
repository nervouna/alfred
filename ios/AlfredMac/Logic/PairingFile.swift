import Foundation

/// A pairing the owner gives the Mac app as a file: what `pair --json` printed, saved as a `.json` file.
enum PairingFile {
    /// A pairing is a few hundred bytes; a file much larger is not one, and is not read.
    static let maxBytes = 64 * 1024

    enum Failure: Error, Equatable {
        case unreadable
        case tooLarge
        case notText
    }

    /// The file's text, which `AppModel.pair(with:)` reads.
    static func text(at url: URL) throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let data: Data
        do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            data = try handle.read(upToCount: maxBytes + 1) ?? Data()
        } catch {
            throw Failure.unreadable
        }
        guard data.count <= maxBytes else { throw Failure.tooLarge }
        guard let text = String(data: data, encoding: .utf8) else { throw Failure.notText }
        return text
    }

    /// What the pairing screen says when the file could not be read.
    static func message(for failure: Failure) -> String {
        switch failure {
        case .unreadable: "无法读取这个文件"
        case .tooLarge: "这个文件太大，不是配对信息"
        case .notText: "这个文件不是文本"
        }
    }
}
