import Foundation

@testable import AlfredAppCore

/// A speaker the test listens to: it records what the model asks it to say and every stop. By default an utterance is
/// said at once; `holds` keeps each one going until the test lets it finish, cuts it off, or the model stops it.
@MainActor
final class FakeSpeech: SpeechSystem {
    struct Said: Equatable {
        let text: String
        let voiceId: String?
        let language: SpeechLanguage
    }

    var installed: [SpeechVoice] = []
    var holds = false
    /// Called on each stop: a shared log orders it against other fakes.
    var onStop: (() -> Void)?
    private(set) var said: [Said] = []
    private(set) var stops = 0
    private var current: CheckedContinuation<SpeechEnd, Never>?

    var texts: [String] { said.map(\.text) }
    var isSaying: Bool { current != nil }

    func voices() -> [SpeechVoice] { installed }

    func speak(_ text: String, voiceId: String?, language: SpeechLanguage) async -> SpeechEnd {
        said.append(Said(text: text, voiceId: voiceId, language: language))
        guard holds else { return .finished }
        return await withCheckedContinuation { current = $0 }
    }

    func stop() {
        stops += 1
        onStop?()
        end(.cancelled)
    }

    /// The current utterance was said to the end.
    func finish() {
        end(.finished)
    }

    /// The system cut the current utterance off (an interruption, a route lost), without the model asking.
    func interrupt() {
        end(.cancelled)
    }

    private func end(_ how: SpeechEnd) {
        current?.resume(returning: how)
        current = nil
    }
}
