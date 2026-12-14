import Foundation

/// Why the server's audio for a reply could not be had. The app reads the reply with the on-device voice in every case;
/// the kinds tell a test or a log which one it was.
public enum SpeechAudioFailure: Error, Hashable, Sendable {
    /// 404: no such reply, or not one of Alfred's.
    case notFound
    /// 422: the reply has an error or nothing to read.
    case unreadable
    /// 503: speech is not set up on the server or its call failed.
    case unavailable
    /// 401 or 403: the credentials are not accepted.
    case refused
    /// Any other status.
    case http(status: Int)
    /// No answer within `AlfredClient.speechTimeout`.
    case timedOut
    /// The request did not complete (no network, a lost connection).
    case network(URLError.Code)
    /// A 200 with no bytes. (Bytes that are not audio fail later, when the app tries to play them.)
    case notAudio
}

extension AlfredClient {
    /// How long the server has to answer for a reply's audio: the first request for a long reply synthesizes it.
    public static let speechTimeout: TimeInterval = 25

    /// GET /api/speech/<message id>: the reply as MP3 bytes. The request carries the id and nothing else; the server
    /// derives the text from the stored reply. Any failure is a `SpeechAudioFailure`; a cancelled call throws
    /// `CancellationError`.
    public func speechAudio(messageId: String, timeout: TimeInterval = AlfredClient.speechTimeout) async throws -> Data {
        do {
            return try await withThrowingTaskGroup(of: Data.self) { group in
                group.addTask { try await self.fetchSpeech(messageId: messageId) }
                group.addTask {
                    try await Task.sleep(for: .seconds(timeout))
                    throw SpeechAudioFailure.timedOut
                }
                defer { group.cancelAll() }
                return try await group.next() ?? Data()
            }
        } catch let failure as SpeechAudioFailure {
            throw failure
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as AlfredError {
            switch error {
            case .unauthorized, .forbidden: throw SpeechAudioFailure.refused
            case let .http(status, _):
                switch status {
                case 404: throw SpeechAudioFailure.notFound
                case 422: throw SpeechAudioFailure.unreadable
                case 503: throw SpeechAudioFailure.unavailable
                default: throw SpeechAudioFailure.http(status: status)
                }
            }
        } catch let error as URLError {
            if error.code == .cancelled, Task.isCancelled { throw CancellationError() }
            throw error.code == .timedOut ? SpeechAudioFailure.timedOut : SpeechAudioFailure.network(error.code)
        }
    }
}
