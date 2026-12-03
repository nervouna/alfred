import Foundation

/// A file a run wrote, relative to the workspace, and the tool that wrote it.
public struct RunFile: Decodable, Hashable, Sendable {
    public let path: String
    public let tool: String
}

/// The client's view of a run: one execution of the agent, or a subagent of one.
public struct Run: Decodable, Hashable, Sendable {
    public let id: String
    /// The bot the object belongs to. Missing means Alfred, and so does `"alfred"`: see `Bot.isAlfred`.
    public let botId: String?
    public let kind: RunKind
    public let taskId: String?
    /// Set on a revision run: the document it revised.
    public let documentId: String?
    public let parentRunId: String?
    /// Set on an ask run only: the bot whose run asked it (`alfred` for Alfred).
    public let askedBy: String?
    public let title: String
    public let status: RunStatus
    public let model: String?
    public let startedAt: Date
    public let endedAt: Date?
    public let costUsd: Double
    public let files: [RunFile]
    public let error: String?
    /// Set only on a run that ended quietly: its one-line note for the owner.
    public let quietNote: String?

    private enum CodingKeys: String, CodingKey {
        case id, botId, kind, taskId, documentId, parentRunId, askedBy, title, status, model, startedAt, endedAt, costUsd, files, error, quietNote
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        botId = try container.decodeIfPresent(String.self, forKey: .botId)
        kind = try container.decode(RunKind.self, forKey: .kind)
        taskId = try container.decodeIfPresent(String.self, forKey: .taskId)
        documentId = try container.decodeIfPresent(String.self, forKey: .documentId)
        parentRunId = try container.decodeIfPresent(String.self, forKey: .parentRunId)
        askedBy = try container.decodeIfPresent(String.self, forKey: .askedBy)
        title = try container.decode(String.self, forKey: .title)
        status = try container.decode(RunStatus.self, forKey: .status)
        model = try container.decodeIfPresent(String.self, forKey: .model)
        startedAt = try container.decodeTimestamp(forKey: .startedAt)
        endedAt = try container.decodeTimestampIfPresent(forKey: .endedAt)
        costUsd = try container.decode(Double.self, forKey: .costUsd)
        files = try container.decode([RunFile].self, forKey: .files)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        quietNote = try container.decodeIfPresent(String.self, forKey: .quietNote)
    }
}

/// One step of a run's timeline: a tool the run used, and what it was used on.
public struct Step: Decodable, Hashable, Sendable {
    public let at: Date
    public let tool: String
    public let detail: String
    /// Set for a step a subagent took: its role.
    public let agent: String?

    private enum CodingKeys: String, CodingKey {
        case at, tool, detail, agent
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        at = try container.decodeTimestamp(forKey: .at)
        tool = try container.decode(String.self, forKey: .tool)
        detail = try container.decode(String.self, forKey: .detail)
        agent = try container.decodeIfPresent(String.self, forKey: .agent)
    }
}
