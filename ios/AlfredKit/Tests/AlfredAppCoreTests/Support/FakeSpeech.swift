import AlfredKit
import Foundation
import Synchronization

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
    /// The server's audio the model asked it to play, and whether the next play finds the bytes unplayable.
    private(set) var played: [Data] = []
    var playsNothing = false
    private(set) var said: [Said] = []
    private(set) var stops = 0
    private var current: CheckedContinuation<SpeechEnd, Never>?

    var texts: [String] { said.map(\.text) }
    var isSaying: Bool { current != nil }

    /// How many times the model enumerated the installed voices.
    private(set) var voiceReads = 0

    func voices() -> [SpeechVoice] {
        voiceReads += 1
        return installed
    }

    func speak(_ text: String, voiceId: String?, language: SpeechLanguage) async -> SpeechEnd {
        said.append(Said(text: text, voiceId: voiceId, language: language))
        guard holds else { return .finished }
        return await withCheckedContinuation { current = $0 }
    }

    func play(_ audio: Data) async -> SpeechPlayback {
        played.append(audio)
        if playsNothing { return .unplayable }
        guard holds else { return .ended(.finished) }
        return .ended(await withCheckedContinuation { current = $0 })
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

/// The server's audio, scripted: by default every fetch fails as a server without speech does, so a test of the
/// on-device voice stays on it. `answer` sets what a fetch gives; `holds` keeps each fetch open until the test releases
/// it, and a held fetch ignores cancellation, as a late answer would, so the model's own check is what is tested.
final class FakeSpeechAudio: Sendable {
    private struct State {
        var answer: Result<Data, any Error> = .failure(SpeechAudioFailure.unavailable)
        var holds = false
        var ids: [String] = []
        var waiting: [CheckedContinuation<Data, any Error>] = []
    }

    private let state = Mutex(State())

    var answer: Result<Data, any Error> {
        get { state.withLock { $0.answer } }
        set { state.withLock { $0.answer = newValue } }
    }

    var holds: Bool {
        get { state.withLock { $0.holds } }
        set { state.withLock { $0.holds = newValue } }
    }

    /// The message ids fetched, in order.
    var ids: [String] { state.withLock { $0.ids } }
    var pending: Int { state.withLock { $0.waiting.count } }

    func fetch(_ client: AlfredClient, _ id: String) async throws -> Data {
        let held = state.withLock { state in
            state.ids.append(id)
            return state.holds
        }
        guard held else { return try state.withLock { $0.answer }.get() }
        return try await withCheckedThrowingContinuation { continuation in
            state.withLock { $0.waiting.append(continuation) }
        }
    }

    /// Answers every held fetch with `answer`.
    func release() {
        let (result, waiting) = state.withLock { state in
            defer { state.waiting = [] }
            return (state.answer, state.waiting)
        }
        for continuation in waiting { continuation.resume(with: result) }
    }
}
