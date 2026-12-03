import AlfredKit
import Foundation

/// The line of a result: a part of the item's text, and where the query's words are in it.
public struct ChatSearchSnippet: Hashable, Sendable {
    /// One line, with `…` where the text was cut.
    public let text: String
    /// The words' places in `text`, as ranges of characters (not of UTF-16 units or bytes), in order, not overlapping.
    public let matches: [Range<Int>]
}

/// One item of a chat that matches a query.
public struct ChatSearchResult: Hashable, Sendable, Identifiable {
    public enum Sender: Hashable, Sendable {
        case owner
        /// Alfred, or the bot whose chat it is.
        case assistant
    }

    /// The chat the item is in (`Bot.alfredId` or a bot's id), and the item's id in its timeline (`TimelineItem.id`).
    public let chatId: String
    public let itemId: String
    /// A message's time. A question has none of its own: it takes the time of the message before it, or of the one after
    /// it when it is asked first.
    public let at: Date
    public let sender: Sender
    public let snippet: ChatSearchSnippet

    public var id: String { chatId + "/" + itemId }
}

/// Searches the messages and questions the app already holds. It matches the plain text of a message (what 复制 gives, so
/// Markdown syntax and link targets do not match) and its files' names, and a question's text and its answers. A query is
/// split at white space and every word must occur in the item; case, diacritics and full or half width do not matter, and
/// a word matches inside a longer one, which is what Chinese needs.
///
/// A message never changes once stored, so its text is folded once and kept here between searches. A search reads the
/// timelines it is given, so a message that arrives after one search is found by the next.
public struct ChatSearch: Sendable {
    public static let limit = 200
    /// How many characters of the text a snippet shows before the first word it matches, and at most in all.
    static let contextBefore = 20
    static let maxLength = 80

    /// One item's text for matching: the characters as shown (a line break as a space), the same folded, and for each
    /// folded character the one it came from.
    private struct Text: Sendable {
        let characters: [Character]
        let folded: [Character]
        let origin: [Int]

        init(_ string: String) {
            var characters: [Character] = []
            var folded: [Character] = []
            var origin: [Int] = []
            for character in string {
                let shown: Character = character.isNewline ? " " : character
                for piece in ChatSearch.fold(shown) {
                    folded.append(piece)
                    origin.append(characters.count)
                }
                characters.append(shown)
            }
            self.characters = characters
            self.folded = folded
            self.origin = origin
        }

        /// The folded index where `word` starts at or after `start`.
        func find(_ word: [Character], from start: Int = 0) -> Int? {
            guard let first = word.first, folded.count >= word.count else { return nil }
            var index = start
            let last = folded.count - word.count
            while index <= last {
                if folded[index] == first {
                    var offset = 1
                    while offset < word.count, folded[index + offset] == word[offset] { offset += 1 }
                    if offset == word.count { return index }
                }
                index += 1
            }
            return nil
        }

        /// The places of `word`, as ranges of `characters`.
        func occurrences(of word: [Character]) -> [Range<Int>] {
            var result: [Range<Int>] = []
            var from = 0
            while let index = find(word, from: from) {
                result.append(origin[index]..<(origin[index + word.count - 1] + 1))
                from = index + 1
            }
            return result
        }
    }

    private struct Cached: Sendable {
        /// What the text was made from, for an item that can change (a question); nil for one that cannot.
        let source: String?
        let text: Text
    }

    private var cache: [String: Cached] = [:]

    public init() {}

    /// The items of `timelines` that match `query`, newest first, at most `limit`. An empty or blank query gives none.
    public mutating func results(for query: String, in timelines: [Timeline]) -> [ChatSearchResult] {
        let words = query.split(whereSeparator: \.isWhitespace).map { Self.fold(String($0)) }
        guard !words.isEmpty, !words.contains(where: \.isEmpty) else { return [] }

        struct Hit {
            let chatId: String
            let item: TimelineItem
            let at: Date
            let order: Int
            let text: Text
        }
        var hits: [Hit] = []
        var order = 0
        for timeline in timelines {
            let items = timeline.items
            for (index, item) in items.enumerated() {
                order += 1
                guard let text = text(of: item, chatId: timeline.botId), words.allSatisfy({ text.find($0) != nil }) else { continue }
                hits.append(Hit(chatId: timeline.botId, item: item, at: Self.time(of: item, at: index, in: items), order: order, text: text))
            }
        }
        hits.sort { $0.at != $1.at ? $0.at > $1.at : $0.order > $1.order }
        return hits.prefix(Self.limit).map { hit in
            ChatSearchResult(
                chatId: hit.chatId,
                itemId: hit.item.id,
                at: hit.at,
                sender: Self.sender(of: hit.item),
                snippet: Self.snippet(of: hit.text, words: words)
            )
        }
    }

    // MARK: Text of an item

    private mutating func text(of item: TimelineItem, chatId: String) -> Text? {
        let key = chatId + "/" + item.id
        switch item {
        case let .message(message):
            if let cached = cache[key] { return cached.text }
            let blocks = MarkdownDocument.blocks(from: message.text, keepsLineBreaks: true)
            let names = message.files.map { URL(filePath: $0.path).lastPathComponent }
            let text = Text(([MarkdownDocument.plainText(blocks)] + names).filter { !$0.isEmpty }.joined(separator: "\n"))
            cache[key] = Cached(source: nil, text: text)
            return text
        case let .question(record):
            let asked = record.asked.questions.map(\.question)
            var given: [String] = []
            if case let .answered(answers) = record.state {
                given = asked.compactMap { answers[$0] }
                // Free text can answer every question under its own text: the card shows that then.
                if given.isEmpty { given = answers.values.sorted() }
            }
            let source = (asked + given).joined(separator: "\n")
            if let cached = cache[key], cached.source == source { return cached.text }
            // The card shows a question as inline Markdown, and a confirmation's text is escaped for that (`$1\.00`).
            let text = Text((asked.map { MarkdownDocument.inline($0).plainText } + given).joined(separator: "\n"))
            cache[key] = Cached(source: source, text: text)
            return text
        }
    }

    private static func time(of item: TimelineItem, at index: Int, in items: [TimelineItem]) -> Date {
        if case let .message(message) = item { return message.at }
        for item in items[..<index].reversed() {
            if case let .message(message) = item { return message.at }
        }
        for item in items[(index + 1)...] {
            if case let .message(message) = item { return message.at }
        }
        return .distantPast
    }

    private static func sender(of item: TimelineItem) -> ChatSearchResult.Sender {
        if case let .message(message) = item, message.direction == .inbound { return .owner }
        return .assistant
    }

    // MARK: Folding

    private static let foldOptions: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]

    /// A character without case, diacritics and width. It can be more than one (ß), or none.
    private static func fold(_ character: Character) -> [Character] {
        if let ascii = character.asciiValue, character != "\r\n" {
            return [Character(UnicodeScalar(ascii >= 65 && ascii <= 90 ? ascii + 32 : ascii))]
        }
        return Array(String(character).folding(options: foldOptions, locale: nil))
    }

    private static func fold(_ string: String) -> [Character] {
        string.flatMap(fold)
    }

    // MARK: Snippet

    private static func snippet(of text: Text, words: [[Character]]) -> ChatSearchSnippet {
        let found = words.flatMap { text.occurrences(of: $0) }
        guard let first = found.min(by: { $0.lowerBound != $1.lowerBound ? $0.lowerBound < $1.lowerBound : $0.upperBound > $1.upperBound }) else {
            return ChatSearchSnippet(text: "", matches: [])
        }
        let count = text.characters.count
        var start = max(0, first.lowerBound - contextBefore)
        var end = min(count, max(start + maxLength, first.upperBound))
        // At the end of the text, show what comes before rather than leave the line short.
        if end == count { start = max(0, min(start, count - maxLength)) }
        // Never begin or end on a space that is not next to the word.
        while start < first.lowerBound, text.characters[start] == " " { start += 1 }
        while end > first.upperBound, text.characters[end - 1] == " " { end -= 1 }

        let prefix = start > 0 ? "…" : ""
        let suffix = end < count ? "…" : ""
        let shift = prefix.count - start
        let inside = found.filter { $0.lowerBound >= start && $0.upperBound <= end }.sorted { $0.lowerBound < $1.lowerBound }
        var matches: [Range<Int>] = []
        for range in inside {
            let shifted = (range.lowerBound + shift)..<(range.upperBound + shift)
            if let last = matches.last, shifted.lowerBound <= last.upperBound {
                matches[matches.count - 1] = last.lowerBound..<max(last.upperBound, shifted.upperBound)
            } else {
                matches.append(shifted)
            }
        }
        return ChatSearchSnippet(text: prefix + String(text.characters[start..<end]) + suffix, matches: matches)
    }
}
