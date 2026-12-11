import AVFoundation

/// The one owner of the app's audio session: every change of its category, and every activation and deactivation, goes
/// through here. Dictation records with it, speech plays with it, never both: recording takes it from speech (which is
/// stopped first), speech is refused while dictation holds it, and each side gives it back only while it still holds it,
/// so a late stop of one never deactivates the session the other uses.
@MainActor
final class AudioSessionOwner {
    static let shared = AudioSessionOwner()

    private enum Holder: Equatable {
        /// A recording, by the lease it was given.
        case dictation(Int)
        case speech
    }

    private var holder: Holder?
    private var leases = 0
    /// Stops what speech is saying: recording calls it before it touches the session.
    var stopSpeech: (() -> Void)?

    private init() {}

    /// Takes the session to record. Speech stops first. Returns the lease that gives it back.
    func beginRecording() throws -> Int {
        stopSpeech?()
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.record, mode: .measurement)
        try audio.setActive(true)
        leases += 1
        holder = .dictation(leases)
        return leases
    }

    /// Gives the session back after a recording, unless another has taken it since.
    func endRecording(_ lease: Int) {
        guard holder == .dictation(lease) else { return }
        holder = nil
        deactivate()
    }

    /// Takes the session to speak, ducking other audio; false while dictation holds it or when the system refuses.
    func beginSpeaking() -> Bool {
        switch holder {
        case .dictation: return false
        case .speech: return true
        case nil: break
        }
        let audio = AVAudioSession.sharedInstance()
        do {
            try audio.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
            try audio.setActive(true)
        } catch {
            return false
        }
        holder = .speech
        return true
    }

    /// Gives the session back once speech is over, so other audio comes back; nothing when speech does not hold it.
    func endSpeaking() {
        guard holder == .speech else { return }
        holder = nil
        deactivate()
    }

    private func deactivate() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
