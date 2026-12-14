import AlfredAppCore
import AVFoundation

/// Replies read aloud on the phone with `AVSpeechSynthesizer`, whose voices run on the device. The audio session is
/// taken through `AudioSessionOwner` for each utterance and given back on `stop`. An interruption, a route lost (the
/// headphones pulled) or a reset of the media services cuts off what is said, which the model takes as a stop.
@MainActor
final class LiveSpeech: NSObject, SpeechSystem {
    private let synthesizer = AVSpeechSynthesizer()
    private var current: (utterance: AVSpeechUtterance, done: CheckedContinuation<SpeechEnd, Never>)?
    private var player: AVAudioPlayer?
    private var playing: CheckedContinuation<SpeechEnd, Never>?
    private var playerDelegate: PlayerDelegate?
    private var observers: [any NSObjectProtocol] = []

    override init() {
        super.init()
        synthesizer.delegate = self
        AudioSessionOwner.shared.stopSpeech = { [weak self] in self?.stop() }
        watchTheAudioSession()
    }

    func voices() -> [SpeechVoice] {
        AVSpeechSynthesisVoice.speechVoices().map { voice in
            let quality: SpeechVoice.Quality = switch voice.quality {
            case .premium: .premium
            case .enhanced: .enhanced
            default: .standard
            }
            return SpeechVoice(id: voice.identifier, name: voice.name, language: voice.language, quality: quality)
        }
    }

    func speak(_ text: String, voiceId: String?, language: SpeechLanguage) async -> SpeechEnd {
        end(.cancelled)
        guard AudioSessionOwner.shared.beginSpeaking() else { return .cancelled }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voiceId.flatMap(AVSpeechSynthesisVoice.init(identifier:))
            ?? AVSpeechSynthesisVoice(language: language == .english ? "en-US" : "zh-CN")
        return await withCheckedContinuation { continuation in
            current = (utterance, continuation)
            synthesizer.speak(utterance)
        }
    }

    /// Plays the server's MP3 with an `AVAudioPlayer` under the same audio session as `speak`.
    func play(_ audio: Data) async -> SpeechPlayback {
        end(.cancelled)
        endPlayer(.cancelled)
        guard let player = try? AVAudioPlayer(data: audio) else { return .unplayable }
        guard AudioSessionOwner.shared.beginSpeaking() else { return .ended(.cancelled) }
        let delegate = PlayerDelegate { [weak self] id, finished in
            guard let self, let current = self.player, ObjectIdentifier(current) == id else { return }
            endPlayer(finished ? .finished : .cancelled)
        }
        player.delegate = delegate
        guard player.prepareToPlay(), player.play() else {
            AudioSessionOwner.shared.endSpeaking()
            return .unplayable
        }
        self.player = player
        playerDelegate = delegate
        return .ended(await withCheckedContinuation { playing = $0 })
    }

    func stop() {
        endPlayer(.cancelled)
        end(.cancelled)
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
        AudioSessionOwner.shared.endSpeaking()
    }

    /// Ends the audio being played.
    private func endPlayer(_ how: SpeechEnd) {
        player?.stop()
        player = nil
        playerDelegate = nil
        let continuation = playing
        playing = nil
        continuation?.resume(returning: how)
    }

    /// Ends the utterance being said; with `utterance`, only when it is that one.
    private func end(_ how: SpeechEnd, utterance: ObjectIdentifier? = nil) {
        guard let current, utterance == nil || ObjectIdentifier(current.utterance) == utterance else { return }
        self.current = nil
        current.done.resume(returning: how)
    }

    private func watchTheAudioSession() {
        let center = NotificationCenter.default
        let audio = AVAudioSession.sharedInstance()
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: audio, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cutOff() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: audio, queue: .main) { [weak self] note in
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))
            guard reason == .oldDeviceUnavailable || reason == .noSuitableRouteForCategory else { return }
            MainActor.assumeIsolated { self?.cutOff() }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification, object: audio, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cutOff() }
        })
    }

    /// The system took the audio away: stop, if anything is being said.
    private func cutOff() {
        guard current != nil || playing != nil else { return }
        stop()
    }
}

extension LiveSpeech: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.end(.finished, utterance: id) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.end(.cancelled, utterance: id) }
    }
}

/// Tells `LiveSpeech` that the player came to its end.
private final class PlayerDelegate: NSObject, AVAudioPlayerDelegate {
    private let done: @MainActor (ObjectIdentifier, Bool) -> Void

    init(done: @escaping @MainActor (ObjectIdentifier, Bool) -> Void) {
        self.done = done
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let id = ObjectIdentifier(player)
        Task { @MainActor in self.done(id, flag) }
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        let id = ObjectIdentifier(player)
        Task { @MainActor in self.done(id, false) }
    }
}
