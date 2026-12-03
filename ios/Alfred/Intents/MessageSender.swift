import AlfredKit
import Foundation

/// Sends one message to Alfred for the intent, on the keychain's credentials and with no scene or event stream: the
/// system may have started the app in the background just for this. The running app learns of the message from its
/// stream, as of one the Mac sent.
struct MessageSender: Sendable {
    /// Why nothing was sent, or the message did not go through.
    enum Failure: Error, Equatable {
        /// Nothing but white space: the intent asks again.
        case empty
        /// More code points than the server takes (`MAX_TEXT_CHARS`); the count is the text's.
        case tooLong(Int)
        case notPaired
        case failed(String)

        /// What the owner reads.
        var message: String {
            switch self {
            case .empty: "要对 Alfred 说什么？"
            case let .tooLong(count): "这段话有 \(count) 个字符，超过了 \(MessageSender.maxCharacters.formatted(.number.grouping(.automatic).locale(Locale(identifier: "en_US")))) 个字符的上限"
            case .notPaired: "请先在 Alfred 里完成配对"
            case let .failed(message): message
            }
        }
    }

    /// `MAX_TEXT_CHARS` in `src/api/schema.ts`, counted in Unicode scalars.
    static let maxCharacters = 20_000

    /// Each request ends after this many seconds without an answer. The system gives an intent about 30, and there are
    /// two requests at most.
    static let requestTimeout: TimeInterval = 10

    let store: any CredentialStore
    var session: URLSession = .shared
    /// One id for the whole attempt, so that a request repeated after a lost answer is stored once.
    var makeClientId: @Sendable () -> String = { "c-" + UUID().uuidString.lowercased() }

    func send(_ text: String) async throws(Failure) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw .empty }
        let count = text.unicodeScalars.count
        guard count <= Self.maxCharacters else { throw .tooLong(count) }
        guard let credentials = try? store.load() else { throw .notPaired }
        let client = AlfredClient(credentials: credentials, session: session)
        let command = Command.messageSend(clientId: makeClientId(), text: text)
        do {
            do {
                try await client.send(command, timeout: Self.requestTimeout)
            } catch let error as URLError where Self.noAnswer.contains(error.code) {
                try await client.send(command, timeout: Self.requestTimeout)
            }
        } catch {
            throw .failed(SendFailureWords.message(for: error))
        }
    }

    /// A request that got no answer, which may or may not have reached the server.
    private static let noAnswer: Set<URLError.Code> = [.timedOut, .networkConnectionLost]
}
