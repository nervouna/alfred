import Foundation

/// The app API client: commands, uploads, runs, files and push registration, under the paired credentials.
/// Every request carries the Access service token and the device token. The client does not read or write
/// the keychain; it is given its credentials.
public struct AlfredClient: Sendable {
    private let credentials: Credentials
    private let session: URLSession

    public init(credentials: Credentials, session: URLSession = .shared) {
        self.credentials = credentials
        self.session = session
    }

    /// GET /api/ping. Alfred answers 204 when the credentials are accepted.
    public func ping() async throws {
        let request = authorized("GET", try endpoint("/api/ping"))
        _ = try await fetch(request) { $0 == 204 }
    }

    /// POST /api/commands. Any 2xx is success: Alfred answers 202 when it accepts a command and 200 for a duplicate.
    /// `timeout` is how many seconds without an answer end the request, for a caller that has less than the system's 60.
    public func send(_ command: Command, timeout: TimeInterval? = nil) async throws {
        _ = try await post(command, timeout: timeout)
    }

    /// POST /api/commands with `task.create`. Alfred answers 201 with the task.
    public func createTask(_ draft: TaskDraft) async throws -> AlfredTask {
        try JSONDecoder().decode(TaskResult.self, from: await post(.taskCreate(draft))).task
    }

    /// POST /api/commands with `task.update`. Alfred answers 200 with the task.
    public func updateTask(id: String, changes: TaskChanges) async throws -> AlfredTask {
        try JSONDecoder().decode(TaskResult.self, from: await post(.taskUpdate(taskId: id, changes: changes))).task
    }

    /// POST /api/commands with `task.run`: the task runs now, and its next scheduled time stays as it was. A `payload`
    /// is sent with the run when given, as untrusted data for it.
    public func runTask(id: String, payload: String? = nil) async throws {
        try await send(.taskRun(taskId: id, payload: payload))
    }

    /// GET /api/tasks: the tasks, newest created first, with the zone their schedules are computed in.
    public func tasks() async throws -> TaskList {
        try await get(TaskList.self, "/api/tasks")
    }

    /// GET /api/tasks/<id>: a task and its runs.
    public func task(id: String) async throws -> TaskDetail {
        try await get(TaskDetail.self, "/api/tasks/" + Self.encode(id))
    }

    /// POST /api/commands with `document.revise`. Alfred answers 202 with the revision run and the batch.
    public func revise(documentId: String, version: String, annotations: [AnnotationDraft]) async throws -> RevisionAccepted {
        try JSONDecoder().decode(RevisionAccepted.self, from: await post(.documentRevise(
            documentId: documentId,
            version: version,
            annotations: annotations
        )))
    }

    /// POST /api/commands with `document.undo`. Alfred answers 200 with the document.
    public func undoRevision(documentId: String, runId: String) async throws -> AlfredDocument {
        try JSONDecoder().decode(DocumentResult.self, from: await post(.documentUndo(documentId: documentId, runId: runId))).document
    }

    /// POST /api/commands with `idea.accept`. Alfred answers 200 with the idea and the task it made.
    public func acceptIdea(
        ideaId: String,
        title: String,
        brief: String,
        schedule: Schedule?,
        model: TaskModel,
        budgetUsd: Double
    ) async throws -> IdeaAccepted {
        try JSONDecoder().decode(IdeaAccepted.self, from: await post(.ideaAccept(
            ideaId: ideaId,
            title: title,
            brief: brief,
            schedule: schedule,
            model: model,
            budgetUsd: budgetUsd
        )))
    }

    /// POST /api/commands with `idea.reject`. Alfred answers 200 with the idea.
    public func rejectIdea(ideaId: String, reason: RejectionReason, note: String?) async throws -> AlfredIdea {
        try JSONDecoder().decode(IdeaResult.self, from: await post(.ideaReject(ideaId: ideaId, reason: reason, note: note))).idea
    }

    /// POST /api/commands with `idea.generate`. Alfred answers 202 with the generation run, and this returns its id.
    public func generateIdeas() async throws -> String {
        try JSONDecoder().decode(IdeaGenerationAccepted.self, from: await post(.ideaGenerate)).runId
    }

    /// GET /api/ideas: every idea Alfred keeps, newest created first, and the generation run while one is going.
    public func ideas() async throws -> IdeaList {
        try await get(IdeaList.self, "/api/ideas")
    }

    /// POST /api/commands with `settings.update`. Alfred answers 200 with the settings as it now holds them.
    public func updateSettings(_ changes: SettingsChanges) async throws -> AlfredSettings {
        try JSONDecoder().decode(SettingsResult.self, from: await post(.settingsUpdate(changes))).settings
    }

    /// GET /api/settings: the settings, and what the owner has spent today.
    public func settings() async throws -> SettingsDetail {
        try await get(SettingsDetail.self, "/api/settings")
    }

    /// GET /api/bots: the bots, oldest created first. Alfred is not one of them.
    public func bots() async throws -> BotList {
        try await get(BotList.self, "/api/bots")
    }

    /// GET /api/rules: the root ALFRED.md, with the version a save names.
    public func rules() async throws -> Rules {
        try await get(Rules.self, "/api/rules")
    }

    /// POST /api/commands with `rules.save`. Alfred answers 200 with the file as it now holds it. A `version` that is not
    /// the file's current one is a 409, and a text over `maxBytes` or with a NUL a 400.
    public func saveRules(text: String, version: String) async throws -> Rules {
        try JSONDecoder().decode(Rules.self, from: await post(.rulesSave(text: text, version: version)))
    }

    /// GET /api/memories: Alfred's long-term memories, most recently updated first, and how many of the first are in his
    /// system prompt.
    public func memories() async throws -> MemoryList {
        try await get(MemoryList.self, "/api/memories")
    }

    /// POST /api/commands with `memory.create`. Alfred answers 201 with the memory as its new file holds it. A 409 means he
    /// is tidying memory and the owner should try again shortly.
    public func createMemory(name: String, description: String, kind: String, body: String) async throws -> Memory {
        try JSONDecoder().decode(MemoryResult.self, from: await post(.memoryCreate(
            name: name,
            description: description,
            kind: kind,
            body: body
        ))).memory
    }

    /// POST /api/commands with `memory.update`. Alfred answers 200 with the memory as its file now holds it. A `version`
    /// that is not the file's current one is a 409, and so is a busy Alfred; a `file` that is gone is a 404.
    public func updateMemory(
        file: String,
        version: String,
        name: String,
        description: String,
        kind: String,
        body: String
    ) async throws -> Memory {
        try JSONDecoder().decode(MemoryResult.self, from: await post(.memoryUpdate(
            file: file,
            version: version,
            name: name,
            description: description,
            kind: kind,
            body: body
        ))).memory
    }

    /// POST /api/commands with `memory.delete`: the file moves into `.trash/memory/`. Alfred answers 200 with
    /// `{"deleted":true}`, which this takes as done. A stale `version` or a busy Alfred is a 409, a gone `file` a 404.
    public func deleteMemory(file: String, version: String) async throws {
        _ = try await post(.memoryDelete(file: file, version: version))
    }

    /// POST /api/commands with `watcher.update`: pauses or resumes a watcher. Any 2xx is success.
    public func updateWatcher(id: String, status: WatcherStatus) async throws {
        _ = try await post(.watcherUpdate(watcherId: id, status: status))
    }

    /// POST /api/commands with `watcher.delete`. Any 2xx is success.
    public func deleteWatcher(id: String) async throws {
        _ = try await post(.watcherDelete(watcherId: id))
    }

    /// GET /api/watchers: the watchers, oldest created first.
    public func watchers() async throws -> WatcherList {
        try await get(WatcherList.self, "/api/watchers")
    }

    /// GET /api/documents: the documents, newest updated first.
    public func documents() async throws -> DocumentList {
        try await get(DocumentList.self, "/api/documents")
    }

    /// GET /api/documents/<id>: a document with its versions, annotations and revision runs.
    public func document(id: String) async throws -> DocumentDetail {
        try await get(DocumentDetail.self, "/api/documents/" + Self.encode(id))
    }

    /// POST /api/uploads?name=…, streamed from the file on disk. Alfred saves it under `inbox/`.
    /// `progress` is called with the fraction of the body sent, from 0 to 1, as it goes out.
    public func upload(
        fileAt fileURL: URL,
        name: String,
        contentType: String,
        progress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> FileRef {
        var request = authorized("POST", try endpoint("/api/uploads", query: "name=" + Self.encode(name)))
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.upload(
            for: request,
            fromFile: fileURL,
            delegate: progress.map(UploadProgress.init)
        )
        let result = try JSONDecoder().decode(UploadResult.self, from: Self.check(data, response, success: Self.isSuccess))
        return result.file
    }

    /// GET /api/runs: the runs, newest first.
    public func runs() async throws -> [Run] {
        try await get(RunList.self, "/api/runs").runs
    }

    /// GET /api/runs/<id>: a run and its steps.
    public func run(id: String) async throws -> RunDetail {
        try await get(RunDetail.self, "/api/runs/" + Self.encode(id))
    }

    /// GET /api/files/<path>, downloaded to a temporary file. The file keeps its name; each path segment is encoded.
    /// With `version` (a commit id), it is the file's bytes at that version; without, the live file.
    public func file(path: String, version: String? = nil) async throws -> URL {
        let segments = path.components(separatedBy: "/").map(Self.encode).joined(separator: "/")
        let query = version.map { "version=" + Self.encode($0) }
        let request = authorized("GET", try endpoint("/api/files/" + segments, query: query))
        let (downloaded, response) = try await session.download(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard http.statusCode == 200 else {
            throw Self.failure(status: http.statusCode, body: (try? Data(contentsOf: downloaded)) ?? Data())
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        let name = path.components(separatedBy: "/").last.flatMap { $0.isEmpty ? nil : $0 } ?? "file"
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let destination = folder.appending(path: name)
        try FileManager.default.moveItem(at: downloaded, to: destination)
        return destination
    }

    /// POST /api/push. Alfred answers 204.
    public func registerPush(_ registration: PushRegistration) async throws {
        var request = authorized("POST", try endpoint("/api/push"))
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(registration)
        _ = try await fetch(request) { $0 == 204 }
    }

    /// GET /api/events from an event id, as the body's bytes. Only a 200 gets a stream; any other status throws
    /// before a byte is read.
    func events(after id: Int64) async throws -> URLSession.AsyncBytes {
        var request = authorized("GET", try endpoint("/api/events"))
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue(String(id), forHTTPHeaderField: "Last-Event-ID")
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard http.statusCode == 200 else { throw Self.failure(status: http.statusCode, body: Data()) }
        return bytes
    }

    /// Posts a command and returns the response body. Any 2xx is success.
    private func post(_ command: Command, timeout: TimeInterval? = nil) async throws -> Data {
        var request = authorized("POST", try endpoint("/api/commands"))
        if let timeout { request.timeoutInterval = timeout }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(command)
        return try await fetch(request, success: Self.isSuccess)
    }

    private func get<T: Decodable>(_ type: T.Type, _ path: String) async throws -> T {
        let request = authorized("GET", try endpoint(path))
        return try JSONDecoder().decode(T.self, from: await fetch(request, success: Self.isSuccess))
    }

    private func fetch(_ request: URLRequest, success: (Int) -> Bool) async throws -> Data {
        let (data, response) = try await session.data(for: request)
        return try Self.check(data, response, success: success)
    }

    private func authorized(_ method: String, _ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(credentials.accessClientId, forHTTPHeaderField: "CF-Access-Client-Id")
        request.setValue(credentials.accessClientSecret, forHTTPHeaderField: "CF-Access-Client-Secret")
        request.setValue("Bearer \(credentials.deviceToken)", forHTTPHeaderField: "Authorization")
        return request
    }

    /// The server's URL with `path` (already percent-encoded) and an optional encoded query.
    private func endpoint(_ path: String, query: String? = nil) throws -> URL {
        var components = URLComponents(url: credentials.server, resolvingAgainstBaseURL: false)
        components?.percentEncodedPath += path
        components?.percentEncodedQuery = query
        guard let url = components?.url else { throw URLError(.badURL) }
        return url
    }

    private static func check(_ data: Data, _ response: URLResponse, success: (Int) -> Bool) throws -> Data {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard success(http.statusCode) else { throw failure(status: http.statusCode, body: data) }
        return data
    }

    /// The error for a response a call does not expect. 401 and 403 are always the access errors.
    private static func failure(status: Int, body: Data) -> AlfredError {
        switch status {
        case 401:
            return .unauthorized
        case 403:
            return .forbidden
        default:
            let message = try? JSONDecoder().decode(ErrorResponse.self, from: body).error
            return .http(status: status, message: message)
        }
    }

    private static func isSuccess(_ status: Int) -> Bool {
        (200..<300).contains(status)
    }

    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    /// Percent-encodes everything but the RFC 3986 unreserved characters, so one path segment or query value
    /// cannot change the URL's structure. ASCII only: letters from other scripts are encoded too.
    private static func encode(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: unreserved) ?? text
    }
}

/// Reports how much of an upload's body has gone out.
private final class UploadProgress: NSObject, URLSessionTaskDelegate {
    private let report: @Sendable (Double) -> Void

    init(report: @escaping @Sendable (Double) -> Void) {
        self.report = report
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64,
        totalBytesExpectedToSend: Int64
    ) {
        guard totalBytesExpectedToSend > 0 else { return }
        report(min(1, Double(totalBytesSent) / Double(totalBytesExpectedToSend)))
    }
}
