import Foundation

/// How one reply of Alfred's divides into messages. The server sends each part as its own message; the app applies the
/// same rule to a draft, so a reply looks the same while it streams as after it lands.
public enum ReplyParts {
    /// The line that divides a reply. It stands alone on its line, with any whitespace around it.
    public static let separator = "<!-- split -->"

    /// The parts of `text`, trimmed, with the empty ones left out. A separator line inside a fenced code block (a run of
    /// three or more backticks or tildes, up to its closing run, or to the end of an unfinished block) is part of the code.
    public static func split(_ text: String) -> [String] {
        scan(text).map(\.text).filter { !$0.isEmpty }
    }

    /// The parts of a reply still being written that a separator line has closed: the part after the last separator is
    /// still growing and is left out. Trimmed, with the empty ones left out, as in `split`.
    public static func finished(_ text: String) -> [String] {
        scan(text).filter(\.isClosed).map(\.text).filter { !$0.isEmpty }
    }

    /// Every part of `text`, trimmed, empty ones included, and whether a separator line follows it.
    private static func scan(_ text: String) -> [(text: String, isClosed: Bool)] {
        var parts: [[Substring]] = [[]]
        var fence: Fence?
        // Foundation splits on the UTF-16 newline, so the "\r" of a CRLF stays on its line (a Swift `Character` joins them).
        for line in text.components(separatedBy: "\n").map({ Substring($0) }) {
            if let open = fence {
                if open.isClosed(by: line) { fence = nil }
            } else if let opened = Fence(opening: line) {
                fence = opened
            } else if isSeparator(line) {
                parts.append([])
                continue
            }
            parts[parts.count - 1].append(line)
        }
        return parts.enumerated().map { index, lines in
            (lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), index < parts.count - 1)
        }
    }

    /// `split` and `finished` of a text that grows by appending, without reading it all again: a delta costs the work of
    /// its own lines. The lines it completes are folded into the parts closed so far, and the line still being typed is
    /// weighed when the parts are asked for. `finished` and `split` give what `ReplyParts` gives for the whole text.
    public struct Scanner: Hashable, Sendable {
        /// The parts a separator line has closed, trimmed, empty ones included.
        private var closed: [String] = []
        /// The part still open, from its completed lines, and whether it has one.
        private var open = ""
        private var hasOpenLine = false
        private var fence: Fence?
        /// The text after the last newline: a line that may still grow.
        private var tail = ""

        public init() {}

        public mutating func append(_ text: String) {
            guard !text.isEmpty else { return }
            tail += text
            // Foundation splits on the UTF-16 newline, so the "\r" of a CRLF stays on its line (a Swift `Character` joins them).
            while let newline = tail.utf8.firstIndex(of: 10) {
                let line = String(decoding: tail.utf8[..<newline], as: UTF8.self)
                let rest = String(decoding: tail.utf8[tail.utf8.index(after: newline)...], as: UTF8.self)
                consume(Substring(line))
                tail = rest
            }
        }

        /// Takes one completed line.
        private mutating func consume(_ line: Substring) {
            if let current = fence {
                if current.isClosed(by: line) { fence = nil }
            } else if let opened = Fence(opening: line) {
                fence = opened
            } else if ReplyParts.isSeparator(line) {
                closed.append(open.trimmingCharacters(in: .whitespacesAndNewlines))
                open = ""
                hasOpenLine = false
                return
            }
            if hasOpenLine { open += "\n" }
            open += line
            hasOpenLine = true
        }

        /// Whether the line still being typed is a separator, which closes the part before it.
        private var tailCloses: Bool {
            fence == nil && Fence(opening: Substring(tail)) == nil && ReplyParts.isSeparator(Substring(tail))
        }

        /// The parts a separator line has closed, as `ReplyParts.finished` gives them.
        public var finished: [String] {
            var parts = closed
            if tailCloses { parts.append(open.trimmingCharacters(in: .whitespacesAndNewlines)) }
            return parts.filter { !$0.isEmpty }
        }

        /// Every part, as `ReplyParts.split` gives them.
        public var split: [String] {
            var parts = closed
            if tailCloses {
                parts.append(open.trimmingCharacters(in: .whitespacesAndNewlines))
                parts.append("")
            } else {
                parts.append(((hasOpenLine ? open + "\n" : "") + tail).trimmingCharacters(in: .whitespacesAndNewlines))
            }
            return parts.filter { !$0.isEmpty }
        }
    }

    private static func isSeparator(_ line: Substring) -> Bool {
        line.trimmingCharacters(in: .whitespacesAndNewlines) == separator
    }

    /// A code fence: its character and the length of its run.
    private struct Fence: Hashable, Sendable {
        let character: Character
        let length: Int

        init?(opening line: Substring) {
            let line = line.drop { $0 == " " || $0 == "\t" }
            guard let first = line.first, first == "`" || first == "~" else { return nil }
            let run = line.prefix { $0 == first }
            guard run.count >= 3 else { return nil }
            // The info string of a backtick fence has no backtick: otherwise the run is inline code.
            if first == "`", line.dropFirst(run.count).contains("`") { return nil }
            character = first
            length = run.count
        }

        func isClosed(by line: Substring) -> Bool {
            let line = line.drop { $0 == " " || $0 == "\t" }
            let run = line.prefix { $0 == character }
            return run.count >= length && line.dropFirst(run.count).allSatisfy { $0.isWhitespace }
        }
    }
}
