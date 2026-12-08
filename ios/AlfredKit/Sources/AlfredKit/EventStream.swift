import Foundation

/// A stored event's frame as the server sent it: its id and its data, the JSON text of the stored event. The server
/// sends the same event as the same text every time, so the text is what the app keeps, and a later build decodes it.
public struct StoredFrame: Hashable, Sendable {
    public let id: Int64
    public let text: String

    public init(id: Int64, text: String) {
        self.id = id
        self.text = text
    }
}

/// What an event stream reports: a connection coming up or going down, the stream events, and the stop on an access
/// error (401 or 403), after which the stream does not retry. A connection's events arrive in two parts: the backlog
/// as one `backlog`, then each later event as it happens as a `received`.
///
/// Each stored event comes with its frame (`stored`), and so does a stored frame this build cannot decode: in the
/// backlog its frame is there without an event, after the backlog it is a `skipped`. Live events have no frame.
public enum EventStreamUpdate: Hashable, Sendable {
    case connected
    /// Everything the server had when the connection came up, in order, so the app can apply it in one piece. It is
    /// empty when there was nothing to catch up on. A connection that ends before the server said the backlog was
    /// complete reports what it got as a `backlog` before its `disconnected`, unless that was nothing, with `caughtUp`
    /// false. `stored` holds the frame of every stored event in it, in order, including those that did not decode.
    case backlog([StreamEvent], stored: [StoredFrame] = [], caughtUp: Bool = true)
    /// An event after the backlog, with its frame when it is a stored one.
    case received(StreamEvent, stored: StoredFrame? = nil)
    /// A stored frame after the backlog that this build cannot decode.
    case skipped(StoredFrame)
    case disconnected
    case stopped(AlfredError)
}

/// Follows `/api/events` from an event id. It reconnects after a drop, resuming with `Last-Event-ID`, waiting 1, 2, 4 ...
/// seconds up to 30 between attempts (the wait starts over after a connection that delivered an event). A connection
/// that stays silent for 75 s, with no frame and no ping, is dropped. A 401 or 403 stops the stream.
///
/// The server ends the backlog of a connection with a `caught-up` frame (no id), once per connection. Until it comes,
/// the events are held back; a server that does not send it keeps them until the connection ends.
///
/// Time comes in through `sleep`, which both the waits and the watchdog use; the default is `Task.sleep`. Call
/// `updates()` once. Cancelling the task that consumes the updates stops the stream.
public actor EventStream {
    static let initialDelay = Duration.seconds(1)
    static let maxDelay = Duration.seconds(30)
    static let idleLimit = Duration.seconds(75)
    /// The name of the frame that ends a backlog.
    static let caughtUpEvent = "caught-up"

    private let client: AlfredClient
    private let sleep: @Sendable (Duration) async throws -> Void
    private var lastEventId: Int64
    /// Whether the current connection has delivered a stream event.
    private var productive = false
    /// Whether the current connection has seen the `caught-up` frame.
    private var caughtUp = false
    /// The events the current connection has read since it came up, held until the `caught-up` frame.
    private var backlog: [StreamEvent] = []
    /// The frames of the stored events in `backlog`, and of those that did not decode.
    private var backlogFrames: [StoredFrame] = []

    public init(
        client: AlfredClient,
        after lastEventId: Int64 = 0,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.client = client
        self.lastEventId = lastEventId
        self.sleep = sleep
    }

    /// The updates, starting with the first connection. It reads no state of the actor, so the caller takes the stream
    /// without an await.
    public nonisolated func updates() -> AsyncStream<EventStreamUpdate> {
        AsyncStream { continuation in
            let task = Task { await self.run(continuation) }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func run(_ continuation: AsyncStream<EventStreamUpdate>.Continuation) async {
        var wait = Self.initialDelay
        while !Task.isCancelled {
            do {
                try await connect(continuation)
            } catch let error as AlfredError where error == .unauthorized || error == .forbidden {
                continuation.yield(.stopped(error))
                break
            } catch {
                // A connection that failed is retried like one that dropped.
            }
            if Task.isCancelled { break }
            continuation.yield(.disconnected)
            if productive { wait = Self.initialDelay }
            do {
                try await sleep(wait)
            } catch {
                break
            }
            wait = min(wait * 2, Self.maxDelay)
        }
        continuation.finish()
    }

    /// One connection, read to its end. Returns normally when the server closes it or the watchdog drops it.
    private func connect(_ continuation: AsyncStream<EventStreamUpdate>.Continuation) async throws {
        productive = false
        caughtUp = false
        backlog = []
        backlogFrames = []
        // However the connection ends, what it held back goes out before the caller reports the drop. The resume
        // point has moved past those events, so the next connection would not send them again.
        defer {
            if !caughtUp, !backlog.isEmpty || !backlogFrames.isEmpty {
                continuation.yield(.backlog(backlog, stored: backlogFrames, caughtUp: false))
            }
            backlog = []
            backlogFrames = []
        }
        let bytes = try await client.events(after: lastEventId)
        continuation.yield(.connected)
        let watchdog = Watchdog(limit: Self.idleLimit, sleep: sleep)
        try await watchdog.run { try await self.read(bytes, continuation, watchdog) }
    }

    /// Reads frames from the bytes. Every item, heartbeats included, keeps the watchdog from firing.
    private func read(
        _ bytes: URLSession.AsyncBytes,
        _ continuation: AsyncStream<EventStreamUpdate>.Continuation,
        _ watchdog: Watchdog
    ) async throws {
        var parser = SSEParser()
        for try await byte in bytes {
            guard let item = parser.feed(byte) else { continue }
            watchdog.touch()
            guard case let .frame(frame) = item else { continue }
            // Only a frame with an id moves the resume point, and that holds for one that does not decode too.
            let stored = frame.id.flatMap { Int64($0) }.map { StoredFrame(id: $0, text: frame.data) }
            if let stored {
                lastEventId = max(lastEventId, stored.id)
            }
            if frame.event == Self.caughtUpEvent {
                if !caughtUp {
                    caughtUp = true
                    continuation.yield(.backlog(backlog, stored: backlogFrames))
                    backlog = []
                    backlogFrames = []
                }
                continue
            }
            let event = try? JSONDecoder().decode(StreamEvent.self, from: Data(frame.data.utf8))
            if event != nil { productive = true }
            if caughtUp {
                if let event {
                    continuation.yield(.received(event, stored: stored))
                } else if let stored {
                    continuation.yield(.skipped(stored))
                }
            } else {
                if let event { backlog.append(event) }
                if let stored { backlogFrames.append(stored) }
            }
        }
    }
}
