# Computers

A computer is a machine of the owner's that runs a small program, the runner, which holds a request stream open to Alfred, takes jobs from it and reports what they print and how they ended. This note is the channel's protocol: how a computer is paired, the two routes, the messages in each direction, the limits, and what happens on a drop and on Alfred's restart. Code: `src/computers/` (`protocol.ts` the parser, `hub.ts` the job hub), the routes in `src/workbench/` (`server.ts`, `forward.ts`) and `src/api/server.ts`. Examples of every message: [`fixtures/runner/`](../fixtures/runner/README.md). Nothing here is part of the app's contract, and no agent tool reaches a computer yet.

## Pairing and roles

- `node src/cli.ts pair --computer [--name <name>] [--json]` creates a device with the role `computer` and prints its pairing JSON (server, Access service token, device token) once, with no QR code; the name defaults to `computer`. `devices` lists it with the role `computer`, and `devices revoke <id>` locks it out like any device. A device is app, trigger or computer, never two ([workbench](workbench.md#pairing-and-devices)).
- **A computer device** may call `GET /api/runner/stream` and `POST /api/runner/results` on the workbench and nothing else: every other route and method answers 403 before anything is forwarded, and the refusal is logged. An app or trigger device gets 403 on both runner routes.
- The workbench puts `Alfred-Device-Role: computer` and `Alfred-Device-Id: <the device's id>` on what it forwards. It builds those headers itself: a client's own never go on, and a request from an app or trigger device carries neither. Alfred's socket serves `/runner/stream` and `/runner/results` only to a request with the computer role and a device id, and refuses every other route (`/commands`, `/uploads`, `/events`, `/health`) to a request with that role. One computer is one device id: a second stream from it replaces the first.
- **Revocation.** The next request of a revoked device is 401, as for any device. A stream that is open when its device is revoked is closed by the workbench within 2 s (it checks the device store while the stream is open), so a revoked computer gets no more jobs without having to reconnect.

## The two routes

Both are under `/api/` on the workbench (bearer device token, then the Access checks of [workbench](workbench.md#access)) and without the prefix on Alfred's socket.

### `GET /runner/stream`

The request stream: `200`, `Content-Type: application/x-ndjson`, one JSON object and a newline per message, never ended by Alfred except to replace it or on shutdown. The runner reads it line by line. Alfred writes:

| `type` | Fields | Meaning |
|---|---|---|
| `hello` | `streamId`, `keepAliveMs` | First line, sent with the headers. The stream's id and the keep-alive interval: a runner that hears nothing for three intervals treats the stream as dead and reconnects. |
| `exec` | `jobId`, `argv`, `cwd?`, `timeoutMs`, `outputCapBytes` | Run this job. `argv` is the program and its arguments, run without a shell. `timeoutMs` is the wall time (1 ms to 1 h); `outputCapBytes` (1 to 16 MiB) is the most stdout and stderr together the runner keeps and sends. |
| `cancel` | `jobId` | Stop this job. A runner that has no such job ignores it. |
| `ping` | none | Keep-alive, written every 15 s (`KEEP_ALIVE_MS`) so a proxy in front does not cut an idle stream. |

A new stream from the same computer replaces the old one, which Alfred ends. The runner reconnects with a backoff of its own.

### `POST /runner/results`

`Content-Type: application/json`, one batch:

```json
{ "bootId": "b-1a2b3c", "seq": 2, "events": [ … ] }
```

- `bootId` is chosen by the runner each time it starts. `seq` starts at 1 for a boot id and grows by one per batch. The first batch after every connect starts with a `report`.
- Events, in the order they happened:

| `type` | Fields | Meaning |
|---|---|---|
| `report` | `jobIds` | The jobs the runner still has live, sent first after every connect (also an empty list). |
| `output` | `jobId`, `stream` (`stdout` or `stderr`), `data` | Bytes the job wrote, base64. |
| `exit` | `jobId`, `code` or `signal`, `durationMs`, `truncated`, `stoppedBy` | The job ended: exactly one of `code` (an integer) and `signal` (`SIGKILL`) is set. `truncated` says the runner dropped output past the cap. `stoppedBy` is `timeout`, `cancel` or `output-cap`, or `null` when the job ended on its own. |

- **Answers.** `200 {"ack": seq}` when the batch was applied, and `200 {"ack": seq, "duplicate": true}` when its boot id and sequence number were applied before: it is acknowledged and ignored. The runner posts one batch at a time, in order, and repeats a batch until it is acknowledged. `409 {"error", "expectedSeq"}` for a number that skips ahead, or for a new boot id that does not start at 1; the runner starts again from `expectedSeq` or reconnects with a new boot id. `400` for a body that does not fit the schema (nothing of it is applied and the sequence does not move). Alfred has no memory of a computer after it restarts, so the first batch it sees of a boot id sets the number from there.
- **Limits.** A body over 1 MiB (`MAX_RESULTS_BYTES`, 1 048 576 bytes) is `413`, from the workbench before anything is forwarded, and from Alfred's socket too. At most 1000 events per batch. A non-JSON content type is `400`. The runner keeps batches well under the limit and splits a large output over several.

## Jobs, in the hub

`JobHub` (`src/computers/hub.ts`) is created once in `src/cli.ts` beside the API server and handed to it. It keeps every job in memory only.

- **`run(computerId, job, signal)`** sends the `exec` down the computer's stream and resolves with the exit, the captured stdout and stderr and the truncation flag. With no open stream it rejects at once (`JobError` of kind `offline`): jobs are never queued. The job gets a fresh id; an invalid job (empty `argv`, a cap out of range) rejects before anything is sent.
- **Output cap.** Alfred keeps at most `outputCapBytes` of stdout and stderr together, whatever the runner sends; what comes after is dropped and the result is marked truncated, as it is when the runner says so.
- **Cancel.** An aborted `signal` sends `cancel` and the job goes on waiting for the runner's `exit`, which carries `stoppedBy: "cancel"`; the job resolves with it. If none arrives within 10 s (`CANCEL_GRACE_MS`) it rejects (`no-exit`) and the hub forgets the job.
- **Who may report what.** An event for a job is applied only when the hub issued that job to the computer that sent it. An event for a job issued to another computer, or for an id the hub does not hold, is ignored and logged.
- **After `report`.** For every id in a `report` that the hub does not hold for that computer (Alfred restarted, the run ended, the cancel grace ran out), the hub sends `cancel`; so a runner that outlived Alfred's restart stops what it was running. A job whose cancel was requested is cancelled again.
- **A drop.** When a stream ends, its computer's jobs stay pending for 60 s (`RECONNECT_WINDOW_MS`). A new stream in that time keeps them: the runner reports them first and goes on. Past it they reject as lost (`lost`) and the hub forgets them; the runner's next `report` is answered with `cancel` for them. Output posted while the stream is down is still applied: the POST route does not need the stream. A job whose runner reconnects but never sends its exit (the runner restarted and lost the job) stays pending until the caller aborts it; the hub does not time jobs out on its own.
- **Alfred's restart** drops every stream and every job. The runners reconnect, report what is still live, and are told to cancel all of it.
- **Shutdown.** `close()` ends the streams and rejects pending jobs (`closed`).

## Limits, together

| Limit | Value | Defined in |
|---|---|---|
| POST body of `/runner/results` | 1 MiB | `MAX_RESULTS_BYTES`, `protocol.ts` |
| Keep-alive interval | 15 s | `KEEP_ALIVE_MS`, `protocol.ts` |
| Reconnect window | 60 s | `RECONNECT_WINDOW_MS`, `protocol.ts` |
| Cancel grace | 10 s | `CANCEL_GRACE_MS`, `protocol.ts` |
| Job timeout, output cap | up to 1 h, up to 16 MiB | `MAX_TIMEOUT_MS`, `MAX_OUTPUT_CAP_BYTES`, `protocol.ts` |
| Bytes unread on a stream before it is dropped | 1 MiB | `hub.ts` |

## What is refused

A computer device on any route but the two (403); an app or trigger device on the two (403); a runner route without the computer role and a device id on Alfred's socket (403); a computer role on any other socket route (403); a body over 1 MiB (413); a batch that does not fit the schema (400); a batch that skips ahead (409); a job for a computer with no stream (rejected, not queued).
