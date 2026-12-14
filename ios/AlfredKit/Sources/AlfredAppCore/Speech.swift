import AlfredKit
import Foundation
import NaturalLanguage
import Observation

/// The language a reply is read in: Chinese with the voice the owner chose, English with the best English voice.
public enum SpeechLanguage: Hashable, Sendable {
    case chinese
    case english
}

/// A voice the phone has installed.
public struct SpeechVoice: Identifiable, Hashable, Sendable {
    public enum Quality: Int, Comparable, Sendable {
        case standard = 1
        case enhanced
        case premium

        public static func < (lhs: Quality, rhs: Quality) -> Bool {
            lhs.rawValue < rhs.rawValue
        }
    }

    /// The system's identifier of the voice.
    public let id: String
    public let name: String
    /// The voice's language as BCP 47, `zh-CN` or `en-US`.
    public let language: String
    public let quality: Quality

    public init(id: String, name: String, language: String, quality: Quality) {
        self.id = id
        self.name = name
        self.language = language
        self.quality = quality
    }
}

/// How one utterance ended: said to the end, or cut off (a stop, an interruption, a route lost, the audio refused).
public enum SpeechEnd: Hashable, Sendable {
    case finished
    case cancelled
}

/// How playing a reply's audio from the server went: it ended as an utterance does, or the audio could not be played
/// at all (not decodable), in which case the reply is still unread.
public enum SpeechPlayback: Hashable, Sendable {
    case ended(SpeechEnd)
    case unplayable
}

/// What the app asks of the system to read text aloud on the phone, behind a protocol so tests can drive it. The speech
/// is made on the device; nothing is sent anywhere. The server's audio for a reply is played through `play`.
@MainActor
public protocol SpeechSystem {
    /// The voices installed on the phone.
    func voices() -> [SpeechVoice]
    /// Says `text` in the voice `voiceId` (nil: the system's voice for `language`) and returns once it is said or was cut
    /// off. The audio is the system's for playback while it speaks.
    func speak(_ text: String, voiceId: String?, language: SpeechLanguage) async -> SpeechEnd
    /// Plays the MP3 `audio` the server made for a reply and returns once it is over or was cut off, under the same
    /// audio-session handling as `speak`. `.unplayable` when the bytes cannot be played; nothing was heard then.
    func play(_ audio: Data) async -> SpeechPlayback
    /// Cuts off what is being said, which then returns `.cancelled`, and gives the audio back. The model also calls it
    /// once it has nothing more to say. Calling it when nothing is said does nothing beyond that.
    func stop()
}

/// No speech: nothing is read aloud. The Mac app and the tests that do not speak use it.
@MainActor
public struct NoSpeech: SpeechSystem {
    public init() {}
    public func voices() -> [SpeechVoice] { [] }
    public func speak(_ text: String, voiceId: String?, language: SpeechLanguage) async -> SpeechEnd { .cancelled }
    public func play(_ audio: Data) async -> SpeechPlayback { .ended(.cancelled) }
    public func stop() {}
}

/// What is read aloud for one message, and in which language.
public struct Utterance: Hashable, Sendable {
    public let text: String
    public let language: SpeechLanguage

    public init(text: String, language: SpeechLanguage) {
        self.text = text
        self.language = language
    }
}

/// The text a reply is read as: the bubble's plain text, with a link read as its text, a bare URL left out, a code block
/// said as skipped, cut at `limit` characters. A message with an error, or with no text (only files), is not read.
public enum SpokenText {
    public static let limit = 2000

    public static func utterance(for message: Message) -> Utterance? {
        guard message.error == nil else { return nil }
        return utterance(markdown: message.text)
    }

    public static func utterance(markdown: String) -> Utterance? {
        enum Piece {
            case text(String)
            case code
        }
        var pieces: [Piece] = []
        for block in MarkdownDocument.blocks(from: markdown, keepsLineBreaks: true) {
            switch block.kind {
            case .thematicBreak:
                continue
            case .code:
                pieces.append(.code)
            case let .table(table):
                let rows = ([table.header] + table.rows)
                    .filter { !$0.isEmpty }
                    .map { $0.map(spoken).filter { !$0.isEmpty }.joined(separator: "，") }
                    .filter { !$0.isEmpty }
                pieces.append(.text(rows.joined(separator: "\n")))
            case .paragraph, .heading:
                let body = spoken(block.text)
                guard !body.isEmpty else { continue }
                // A number reads as the item it counts; a bullet is not read.
                let marker = block.marker.flatMap { $0 == "•" ? nil : $0 + " " } ?? ""
                pieces.append(.text(marker + body))
            }
        }
        let prose = pieces.compactMap { piece -> String? in
            if case let .text(text) = piece { text } else { nil }
        }
        let language = language(of: prose.joined(separator: "\n"))
        let skipped = language == .english ? "code skipped" : "代码略过"
        let text = pieces
            .map { piece -> String in
                switch piece {
                case let .text(text): text.trimmingCharacters(in: .whitespacesAndNewlines)
                case .code: skipped
                }
            }
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
        // Nothing to say when only punctuation and whitespace are left, as after an emoji-only reply.
        guard text.contains(where: { $0.isLetter || $0.isNumber }) else { return nil }
        return Utterance(text: String(text.prefix(limit)), language: language)
    }

    /// Chinese unless the recogniser says English: Chinese is the owner's language.
    public static func language(of text: String) -> SpeechLanguage {
        NLLanguageRecognizer.dominantLanguage(for: text) == .english ? .english : .chinese
    }

    /// A run of inline text as it is read: a link's text, unless the text is the address itself, and no bare address.
    private static func spoken(_ text: AttributedString) -> String {
        let bareURL = try! Regex(#"(?i)(https?://|www\.)\S+"#)
        var out = ""
        for run in text.runs {
            let piece = String(text[run.range].characters)
            if let link = run.link, isAddress(piece, of: link) { continue }
            out += piece.replacing(bareURL, with: "")
        }
        return removingEmoji(from: out)
    }

    /// Whether a character is an emoji: a pictograph the platform shows as one (`isEmojiPresentation`, which covers flags,
    /// skin tones and ZWJ sequences), a keycap, or an emoji-capable scalar that U+FE0F asks to show as a picture.
    static func isEmoji(_ character: Character) -> Bool {
        let scalars = character.unicodeScalars
        if scalars.contains(where: { $0.properties.isEmojiPresentation }) { return true }
        if scalars.contains("\u{20E3}") { return true }
        return scalars.contains("\u{FE0F}") && scalars.contains { $0.properties.isEmoji }
    }

    /// The text without its emoji. The space in front of an emoji goes too when the emoji would leave two spaces, or a
    /// space before punctuation or at the end.
    static func removingEmoji(from text: String) -> String {
        let characters = Array(text)
        var out: [Character] = []
        for (index, character) in characters.enumerated() {
            guard isEmoji(character) else {
                out.append(character)
                continue
            }
            if let last = out.last, last.isWhitespace {
                let following: Character? = index + 1 < characters.count ? characters[index + 1] : nil
                if following.map({ $0.isWhitespace || $0.isPunctuation }) ?? true { out.removeLast() }
            }
        }
        return String(out)
    }

    private static func isAddress(_ text: String, of link: URL) -> Bool {
        let text = text.trimmingCharacters(in: .whitespaces)
        if text.contains("://") || text.lowercased().hasPrefix("www.") { return true }
        let address = link.absoluteString
        return address == text || address.hasSuffix("//" + text) || address == "mailto:" + text
    }
}

/// The owner's choices for reading replies aloud: whether to, and the Chinese voice. They are kept on the phone, in
/// `UserDefaults`, and nowhere else. Without defaults (a model made for a test) they are only in memory.
@MainActor
@Observable
public final class SpeechPreferences {
    private static let speaksKey = "alfred.speakReplies"
    private static let voiceKey = "alfred.speechVoice"

    @ObservationIgnored private let defaults: UserDefaults?

    public var speaksReplies: Bool {
        didSet { defaults?.set(speaksReplies, forKey: Self.speaksKey) }
    }

    /// The Chinese voice the owner chose; nil for the best installed one.
    public var voiceId: String? {
        didSet { defaults?.set(voiceId, forKey: Self.voiceKey) }
    }

    public init(defaults: UserDefaults? = nil) {
        self.defaults = defaults
        speaksReplies = defaults?.object(forKey: Self.speaksKey) as? Bool ?? true
        voiceId = defaults?.string(forKey: Self.voiceKey)
    }
}

extension [SpeechVoice] {
    /// The installed voices of a language, best quality first.
    func best(where matches: (SpeechVoice) -> Bool) -> [SpeechVoice] {
        filter(matches).sorted { lhs, rhs in
            if lhs.quality != rhs.quality { return lhs.quality > rhs.quality }
            if (lhs.language == "en-US") != (rhs.language == "en-US") { return lhs.language == "en-US" }
            return lhs.name < rhs.name
        }
    }
}
