import Foundation

/// One event from Alfred's stream. A `type` the client does not know decodes to `.unknown`,
/// and fields it does not know are ignored.
public struct Event: Decodable, Hashable, Sendable {
    public enum Payload: Hashable, Sendable {
        case messageCreated(Message)
        case runUpdated(Run)
        /// Alfred asks the owner something and the run waits.
        case questionAsked(QuestionAsked)
        /// The question was answered, or cancelled.
        case questionAnswered(QuestionAnswered)
        /// A task was created or changed: the whole task, as Alfred now holds it.
        case taskUpdated(AlfredTask)
        /// A document was delivered or changed: the whole document, as Alfred now holds it.
        case documentUpdated(AlfredDocument)
        /// A document was deleted (moved into the agent's trash): the id of the document. Moving it back out announces
        /// it again as `documentUpdated`.
        case documentRemoved(id: String)
        /// An annotation was submitted or changed: the whole annotation, as Alfred now holds it.
        case annotationUpdated(Annotation)
        /// An idea was generated or changed state: the whole idea, as Alfred now holds it.
        case ideaUpdated(AlfredIdea)
        /// A setting changed: the whole settings, as Alfred now holds them.
        case settingsUpdated(AlfredSettings)
        /// A bot was created or changed: the whole bot, as Alfred now holds it. Not part of the chat.
        case botUpdated(Bot)
        /// A watcher was created or changed: the whole watcher, as Alfred now holds it. Not part of the chat.
        case watcherUpdated(Watcher)
        /// A watcher was deleted: its id, and its bot when it has one. Not part of the chat.
        case watcherRemoved(id: String, botId: String?)
        /// The owner granted a bot a computer, changed or withdrew it. Not part of the chat, and the app has no screen for it.
        case computerAccess(ComputerAccessChange)
        /// A bot ran a command on a computer. Not part of the chat, and the app has no screen for it.
        case computerExec(ComputerExecRecord)
        /// An event type this client does not know. Its `data` is not decoded.
        case unknown(type: String)
    }

    public let id: Int64
    public let at: Date
    public let payload: Payload

    private enum CodingKeys: String, CodingKey {
        case id, at, type, data
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(Int64.self, forKey: .id)
        at = try container.decodeTimestamp(forKey: .at)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "message.created":
            payload = .messageCreated(try container.decode(Message.self, forKey: .data))
        case "run.updated":
            payload = .runUpdated(try container.decode(Run.self, forKey: .data))
        case "question.asked":
            payload = .questionAsked(try container.decode(QuestionAsked.self, forKey: .data))
        case "question.answered":
            payload = .questionAnswered(try container.decode(QuestionAnswered.self, forKey: .data))
        case "task.updated":
            payload = .taskUpdated(try container.decode(AlfredTask.self, forKey: .data))
        case "document.updated":
            payload = .documentUpdated(try container.decode(AlfredDocument.self, forKey: .data))
        case "document.removed":
            payload = .documentRemoved(id: try container.decode(DocumentRemoved.self, forKey: .data).id)
        case "annotation.updated":
            payload = .annotationUpdated(try container.decode(Annotation.self, forKey: .data))
        case "idea.updated":
            payload = .ideaUpdated(try container.decode(AlfredIdea.self, forKey: .data))
        case "settings.updated":
            payload = .settingsUpdated(try container.decode(AlfredSettings.self, forKey: .data))
        case "bot.updated":
            payload = .botUpdated(try container.decode(Bot.self, forKey: .data))
        case "watcher.updated":
            payload = .watcherUpdated(try container.decode(Watcher.self, forKey: .data))
        case "watcher.removed":
            let removed = try container.decode(WatcherRemoved.self, forKey: .data)
            payload = .watcherRemoved(id: removed.id, botId: removed.botId)
        case "computer.access":
            payload = .computerAccess(try container.decode(ComputerAccessChange.self, forKey: .data))
        case "computer.exec":
            payload = .computerExec(try container.decode(ComputerExecRecord.self, forKey: .data))
        default:
            payload = .unknown(type: type)
        }
    }

    /// The data of a `document.removed` event.
    private struct DocumentRemoved: Decodable {
        let id: String
    }

    /// The data of a `watcher.removed` event.
    private struct WatcherRemoved: Decodable {
        let id: String
        let botId: String?
    }
}
