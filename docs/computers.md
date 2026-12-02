# Computers

A computer is a machine of the owner's that runs a small program, the runner, which holds a request stream open to Alfred, takes jobs from it and reports what they print and how they ended. This note is the channel's protocol: how a computer is paired, the two routes, the messages in each direction, the limits, and what happens on a drop and on Alfred's restart. Code: `src/computers/` (`protocol.ts` the parser, `hub.ts` the job hub), the routes in `src/workbench/` (`server.ts`, `forward.ts`) and `src/api/server.ts`. Examples of every message: [`fixtures/runner/`](../fixtures/runner/README.md). The channel itself is not part of the app's contract; the only thing of it the app sees is the `computer.exec` event ([The tools](#the-tools)).

## Pairing and roles

- `node src/cli.ts pair --computer [--name <name>] [--json]` creates a device with the role `computer` and prints its pairing JSON (server, Access service token, device token) once, with no QR code; the name defaults to `computer`. `devices` lists it with the role `computer`, and `devices revoke <id>` locks it out like any device. A device is app, trigger or computer, never two ([workbench](workbench.md#pairing-and-devices)).
- **A computer device** may call `GET /api/runner/stream` and `POST /api/runner/results` on the workbench and nothing else: every other route and method answers 403 before anything is forwarded, and the refusal is logged. An app or trigger device gets 403 on both runner routes.
- The workbench puts `Alfred-Device-Role: computer` and `Alfred-Device-Id: <the device's id>` on what it forwards. It builds those headers itself: a client's own never go on, and a request from an app or trigger device carries neither. Alfred's socket serves `/runner/stream` and `/runner/results` only to a request with the computer role and a device id, and refuses every other route (`/commands`, `/uploads`, `/events`, `/health`) to a request with that role. One computer is one device id: a second stream from it replaces the first.
- On the stream the workbench also puts `Alfred-Device-Name`, the device's name from its own store, percent-encoded (a header holds ASCII only). A client's own never goes on, and Alfred ignores a name that is missing, malformed, blank, over 64 characters or holds a control character (the hub then shows the id). The hub keeps the name of each connected computer (`JobHub.connected()`).
- **Revocation.** The next request of a revoked device is 401, as for any device. A stream that is open when its device is revoked is closed by the workbench within 2 s (`endWhenRevoked` in `src/workbench/server.ts` checks the device store, re-read when its file changes, while the stream is open), so a revoked computer gets no more jobs without having to reconnect. This holds when the revoke is made by `devices revoke` in another process; a test in `src/workbench/runner.test.ts` revokes through a second store and checks the hub holds no stream within one keep-alive interval.

## The two routes

Both are under `/api/` on the workbench (bearer device token, then the Access checks of [workbench](workbench.md#access)) and without the prefix on Alfred's socket.

### `GET /runner/stream`

The request stream: `200`, `Content-Type: application/x-ndjson`, one JSON object and a newline per message, never ended by Alfred except to replace it or on shutdown. The runner reads it line by line. Alfred writes:

| `type` | Fields | Meaning |
|---|---|---|
| `hello` | `streamId`, `keepAliveMs` | First line, sent with the headers. The stream's id and the keep-alive interval: a runner that hears nothing for three intervals treats the stream as dead and reconnects. |
| `exec` | `jobId`, `profile`, `argv`, `cwd?`, `stdin?`, `timeoutMs`, `outputCapBytes` | Run this job. `profile` is `observe` or `operate`, required: what the job may do, which the runner confines it to or refuses ([Profiles](#profiles-and-failing-closed)). `argv` is the program and its arguments, run without a shell. `stdin` is base64, at most 1 MiB decoded: written to the process's standard input, which is then closed; without it standard input is empty. `timeoutMs` is the wall time (1 ms to 6 h); `outputCapBytes` (1 to 16 MiB) is the most stdout and stderr together the runner keeps and sends. |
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
- **stdin.** `JobSpec.stdin` is a buffer of at most 1 MiB; the hub sends it as base64 (`exec.stdin`) and both validators refuse a bigger one (the cap is on the decoded bytes: 1 MiB and one byte encode to the same length as 1 MiB). The fail-closed check of [Profiles](#profiles-and-failing-closed) runs before the executor is started, so a refused job never has its stdin written anywhere. A stream is dropped when 4 MiB are unread on it, room for the largest `exec` (1.4 MiB of base64 stdin) and a few more.
- **Long jobs.** `startLong(computerId, owner, spec, onEnd)` sends the `exec` and returns the job's id at once; `owner` is a bot's id. The hub holds the job until it ends, which is the runner's `exit` (its own, a timeout of up to 6 h, a cancel or the output cap), a job lost with its computer (`lost`, as above), a runner that gave no exit within the timeout plus the cancel grace (`no-exit`; the hub's own deadline for a runner that lost the job), or `close()` (`closed`). `onEnd` is called once, then; a job the hub forgot by restarting is never reported. The runner is sent an output cap of 16 MiB and Alfred keeps the last 1 MiB of stdout and stderr together, cut from the front (`LONG_JOB_OUTPUT_KEEP_BYTES`); the byte counts are of everything the job wrote. `longStatus(jobId, owner)` returns the state, the exit or error, the duration (the hub's clock while it runs) and that output; `cancelLong(jobId, owner)` sends `cancel` and the job ends when the runner's exit arrives (`stoppedBy: "cancel"`) or as `no-exit` after the grace. An id that is not held, ended more than an hour ago, or is another owner's gets the same answer (`unknown`). At most 4 jobs per owner are live (`MAX_LIVE_LONG_JOBS`); a fifth throws `LongJobLimitError` and nothing is sent. An ended job stays readable for 1 h (`ENDED_JOB_RETENTION_MS`), dropped when a later call finds it older. A job does not depend on any run: no signal is given to it, so a run's stop leaves it alone.
- **Alfred's restart** drops every stream and every job, long jobs included: nothing of them is kept, and a runner that still runs one is told to cancel it when it reports. The runners reconnect, report what is still live, and are told to cancel all of it.
- **Shutdown.** `close()` ends the streams and rejects pending jobs (`closed`).

## Grants

Which bot may use which computer is the owner's decision, kept as events, never as agent input.

- **The event.** `computer.access` carries `{botId, computerId, computerName, profile}`, `profile` being `observe`, `operate` or `none` (withdraws). `botId` is a bot's id, or `alfred` for Alfred itself. The app decodes it and ignores it; an older app skips it as unknown.
- **The store.** `ComputerAccess` (`src/computers/access.ts`) replays the log from event 0 and folds each event into the current grant per bot and computer; `none` removes it. `src/cli.ts` builds it with the job hub and hands both to the agent handler. Alfred cannot read the device list (it lives in the workbench's state), so it knows a computer only by its stream.
- **Withdrawing or lowering stops running work.** A grant withdrawn (`none`), or lowered from `operate` to `observe`, cancels at once every live long job of that bot on that computer, as `computer_cancel` does (`JobHub.cancelLongOf`, wired by `src/computers/revoke.ts` to `ComputerAccess.onChange`, which itself reaches no computer). Each ends with `stoppedBy: "cancel"` and its end is recorded as usual. A raise, the same profile again, other bots and the same bot's other computers cancel nothing.
- **The card.** `computer_access_propose {botId, computerId, profile}` is offered to Alfred's own attended main thread only: not to a bot's chat, a subagent (denied) or an unattended run. It refuses an unknown bot, and a computer that is not connected now (which also refuses a revoked device), before any card. The card (`电脑权限`) is built from the bot store's name, the hub's name for the computer and the profile; `operate` adds the fixed line `注意：operate 可以改动这台电脑`. Only a tap on 确认 writes the event; a computer that disconnects or is renamed while the card is open is refused. `computer_access_list` lists the grants with names.
- **What reads a grant.** The two access tools send nothing to a computer. The tools of [The tools](#the-tools) read the grants, at each call.

## Profiles and failing closed

A job is sent under a profile, `observe` (look, read-only, unprivileged) or `operate` (may change the machine). The runner's executor declares which profiles it enforces, and the runner refuses a job under any other profile with exit 126 and one line on stderr saying the profile is not enforced; the command never starts. The generic process-group executor enforces none, so a runner that has only it refuses every job unless its config sets `unenforcedProfiles: true`, which is for local tests only ([runner README](../runner/README.md)). There is no other bypass.

What is enforced where:

| Executor | Config | `observe` | `operate` |
|---|---|---|---|
| process group | `executor: "process-group"` (default) | no | no |
| systemd units (Linux) | `executor: "systemd"` | yes, while its job socket exists | no: there is no unit for it |
| container (Mac) | `executor: "container"` | yes, in a container of its own; `["@host", …]` runs the named read-only operations | no: refused |

`executor: "systemd"` and `executor: "container"` are refused at start on any other platform and together with `unenforcedProfiles`. The set of enforced profiles is read at each job: with the socket gone, jobs are refused as above.

### `observe` on Linux

An unprivileged, read-only look at the machine that ends as a whole. A job runs as the user `alfred-observe`, with the supplementary group `systemd-journal` and no other, so it reads what any unprivileged user reads plus the system journal. Everything below is written in the job's unit (`deploy/runner/alfred-job-observe@.service`), not chosen by the runner:

- the system and all homes are read-only; a job can write only in `/tmp`, `/var/tmp` and `/dev/shm`, which are its own, in memory, bounded and gone with it; System V and POSIX message objects are its own; devices are private; no new privileges, no set-user-ID files; kernel tunables, modules and the clock are protected; no new namespaces;
- the runner's configuration and state directories are not visible;
- the network is outbound and the machine's own services; the addresses where cloud providers serve instance metadata are filtered: link-local (`169.254.0.0/16`, `fe80::/10`) and the few known ones outside it, listed in the unit; check the list against the provider before installing on one it does not name (a datagram to it fails at once; a TCP connection never completes, because the kernel retries a dropped first packet);
- `MemoryMax=1G` and `TasksMax=512` per job, all jobs in one slice limited to half the machine's memory, and a `RuntimeMaxSec` a little above the protocol's 6 hours as a last resort.

Every `observe` job on a machine runs as the same user, so two jobs at once can see each other's processes. Bots already share one workspace; one user keeps the machine's side simple.

### The Linux runner

- **Users.** The runner is a system service under `alfred-runner`, with no sudo, no polkit rule, no capability and `NoNewPrivileges`. Jobs run as `alfred-observe`, a different user, so a job cannot signal or trace the runner. The runner has `MemoryMax=512M`; its stop waits until its jobs have ended.
- **One unit per job.** `alfred-job-observe.socket` is a Unix socket (`Accept=yes`, mode 0600, owned by `alfred-runner`, in a root-owned directory under `/run`). Each connection starts an instance of `alfred-job-observe@.service`, whose standard input and output are that connection. There is no socket for `operate`. The runner's only way to influence a job is the job description it sends, and nothing in it can change the unit.
- **Why a job host.** A job needs another user than the runner's and a cgroup that is killed as a whole. The unit's main process is the job host (`runner/linux/job-host.ts`), root inside the unit with only `CAP_SETUID`, `CAP_SETGID`, `CAP_SETPCAP` and `CAP_KILL`: it drops the job to its user and to no capability (`setpriv`), creates a cgroup of its own for the job below the unit's (`Delegate=yes`), and starts the command in it, so every descendant is in that cgroup whatever session or process group it moves to. When the command exits, is stopped (SIGTERM, then after 2 s a kill of the whole cgroup) or the connection closes, it kills the cgroup, waits until it is empty and only then reports the exit. The command inherits no descriptor but its own three.
- **If the host dies,** the unit ends and systemd kills everything in its cgroup, the job's included (`KillMode=control-group`, `OOMPolicy=kill`); the runner sees the connection end without an exit and reports `SIGKILL`, never success.
- **The framing** between the executor and the host (`runner/linux/frames.ts`) is one JSON object per line in both directions, with bounded lines; the host stops reading the command's pipes while the runner is slow to read.
- **Install and check.** `deploy/runner/install.sh` and `runner/linux/check.ts`, described in the [runner README](../runner/README.md). CI runs both on a real systemd, as the job `runner`.

### `observe` on the Mac

A job runs in its own Linux VM, started with Apple's `container` from a local image, and the Mac sees nothing of it but what the owner configured. The runner is the owner's LaunchAgent (no root); the executor is `runner/mac/executor.ts`.

- **One container per job.** A job is one `container run`, spawned without a shell from an absolute path with a fixed environment. Written by the runner, never by the job: a read-only root, `/tmp` and `/work` in memory, an unprivileged user, no capability, an init process, 1 GiB and 2 CPUs, and no published port or socket, no SSH agent, no host variable. The only mounts are the owner's folders, read-only.
- **The job's words cannot be options.** Every word of `argv` follows the image with one fixed letter in front, and the image's launcher (`runner/mac/alfred-job`) takes it off and runs the words. Whatever a word starts with, or if it is empty, `container` never sees it as one of its own options. The working directory is `/work`, or `cwd` resolved against it inside the container; the runner's work root does not apply.
- **Folders.** The config's optional `folders` is a list of `{ "name", "path" }` that only the owner writes; each is mounted read-only at `/mnt/<name>`, and what is mounted is the path with its symlinks resolved. A name is 1 to 32 of `a-z`, `0-9` and `-`, and unique; a path is an existing directory without a comma or a control character. Refused when the runner starts, whatever path or symlink leads there: `/`, the owner's home directory and every directory that holds it, `~/.ssh` and `~/Library` with what is inside them, `/System/Volumes` (the second paths of the Mac's own volumes), and anything that holds or lies inside the runner's configuration or install directory. Nothing an agent sends, and no card on the phone, adds a folder. `folders` is refused with any other executor.
- **Ending a job.** When the command exits, a stop arrives (timeout, cancel, output cap or the runner's own stop) or the client process dies, the client is ended first, then the container is stopped with a 2 s grace, killed if it is still listed, deleted, and the exit is reported only once `container` no longer lists it. Killing the client alone does not stop a container ([#245](https://github.com/nervouna/alfred/issues/245)), so a client that dies on its own is handled the same way. A client a signal ended is reported as that signal, never as success. A container that cannot be removed within the bound is reported as `SIGKILL` with one line on stderr, is logged, and is tried again before the next job.
- **Leftovers.** A container name is `alfred-` and 12 hex digits of a digest of the device id, `-`, and 16 random hex digits; the prefix has a fixed length, so no runner's prefix starts another's. Before the first stream opens, and before a job after a failed removal or after a job's client was ended by a stop (a container may have been registered just as it ended), every container with this runner's prefix that is not a live job is stopped and removed. A container without the prefix is never touched. A runner that died leaves its jobs' containers running; the next start removes them.
- **At most 6 jobs at once,** counting the host's operations; one more is refused with 126 and a line saying so. The slot is held until the exit is reported.
- **Never started, pulled or built by the runner.** Before each job it checks that `container system status` succeeds and the job image's tag is present, and refuses the job with 126 and one line saying which is missing. The owner starts the service (`container system start`); the install script builds the image.
- **The image** (`runner/mac/Containerfile`) is a Debian slim pinned by tag with `curl`, `dnsutils`, `iputils-ping`, `netcat-openbsd`, `jq`, `python3`, `file` and `ripgrep`, and an unprivileged user. A job has the network of its VM: the internet and the local network, outbound.
- **`computer_read` works** inside the container (it is an `exec` of a fixed script) and reads `/mnt/<name>` and the image's files; `computer_write` needs `operate` and is refused as before.
- **Named operations on the Mac itself.** `["@host"]` prints the list, one line each, and `["@host", "<name>"]` runs one: `disk`, `apfs`, `uptime`, `os-version`, `power`, `launchd-failed`, `brew-outdated`, `brew-services`, `time-machine`, `software-updates` and `log-errors` (the unified log's error lines of the last 5 minutes, the last 200). `runner/mac/host-ops.ts` holds the table: each is an absolute command with fixed arguments, read-only, needing no `sudo`, run without a shell in its own process group (stopped as a whole) with a fixed minimal environment in which Homebrew does not update itself. A filter that needs code is TypeScript. Anything else whose first word is exactly `@host` (an unknown name, an extra argument, `stdin`, a `cwd`) is refused with 126; a first word that only starts with `@host` is an ordinary program and goes to the container. The protocol and the tools do not change: it is an ordinary `argv`, recorded like any other.
- **Install and check.** `deploy/runner/install-mac.sh` and `runner/mac/check.ts`, described in the [runner README](../runner/README.md). The check needs the real `container`, so it is run on the Mac by the owner's install step; CI cannot run the VMs, and the tests use a fake `container`.

## The tools

A run whose bot has at least one grant (Alfred is the bot `alfred`) is offered `computer_list`, `computer_exec`, `computer_read`, `computer_write`, `computer_start`, `computer_status` and `computer_cancel`, with no entry in the bot's `tools`: the owner's tap on the grant card was the consent. A bot with no grant is offered none of them, and a direct call is refused. A subagent's call is denied. Code: `src/agent/computer-exec-tools.ts`.

- **`computer_list`** gives each granted computer's name and id, the profile commands run under in this run, and whether it is connected now.
- **`computer_exec {computer, argv, cwd?, timeoutSec?}`** runs one command through `JobHub.run` and waits. `computer` is a name or an id from the list. `timeoutSec` defaults to 120 and is at most 1800; the output cap sent is 1 MiB.
- **`computer_read {computer, path, offset?, maxBytes?}`** is an `exec` job under the run's profile (observe is enough): `argv` is `["sh", "-c", READ_SCRIPT, "sh", path, offset + 1, maxBytes]` with `READ_SCRIPT` = `wc -c < "$1" && tail -c +"$2" < "$1" | head -c "$3"` (`readArgv`). It returns up to `maxBytes` (default 64 KiB, at most 256 KiB) from `offset` (default 0) and the file's total size. Content that is not valid UTF-8, or holds a NUL, is returned as "binary, N bytes" without the bytes; a window that starts or ends inside a character is trimmed to whole characters rather than called binary. A failing command (no such file) is reported with its exit and stderr.
- **`computer_write {computer, path, content, append?}`** is an `exec` job with the content as `stdin`: `argv` is `["sh", "-c", 'cat > "$1"', "sh", path]` (`cat >> "$1"` with `append`; `writeArgv`). Content is at most 1 MiB in bytes. It is refused before the hub, with nothing sent and nothing recorded, when the run's profile is `observe`: an `observe` grant, or any unattended run. An `operate` job may still be refused by the runner (exit 126); the tool reports that as it is.
- **Paths are arguments, never shell text.** A path (and an offset and a count) reaches the process as a positional parameter of a fixed `sh -c` script; a redirect takes it as it is, so a name that starts with `-` or holds `$(…)`, `;` or backticks is a file name. Tests run both tools with such names on the real generic executor and check that no marker is created.
- **`computer_start {computer, argv, cwd?, timeoutSec?}`** starts a long job (`startLong`, owner = the bot) and returns its id at once. `timeoutSec` defaults to 3600 and is at most 21600. The job belongs to the bot, not the run: it outlives the run, and any later run of the same bot may read it with **`computer_status {jobId}`** (running or ended, the exit or error, `stoppedBy`, the duration, and the last 32 KiB of each stream so far, with a note when the 1 MiB window cut the front) or stop it with **`computer_cancel {jobId}`**. No other bot may: its id reads as unknown. `computer_status` needs the bot's grant on the job's computer at the call (a withdrawn grant does not read output back); `computer_cancel` does not, so a withdrawn grant can still stop its job. A fifth live job of a bot is refused (`Refused: …`), is not sent and is not recorded.
- **The profile sent** is the grant's, lowered to `observe` in every unattended run: a scheduled task, a watcher's or a webhook's run (all runs of a task) and a revision run (`jobProfile`, called with `unattended` from `agentOptions`).
- **Checked at each call.** The grant is read from the store when the call is made, never cached at the start of the run: a grant withdrawn mid-run fails the next call before it reaches the runner. A computer that is not connected fails at once (`offline`) and nothing is queued.
- **Stopping.** The run's stop reaches `hub.run` as its abort signal and cancels the job. The hub keeps no deadline for a job, so the call itself aborts at the job's timeout plus `CANCEL_GRACE_MS`; the hub then waits its own grace for the exit and rejects the job (`no-exit`).
- **The result** gives the exit code (or signal), `stoppedBy`, whether output was truncated, the duration, and stdout and stderr each cut to their last 32 KiB with a note of how much was cut.
- **Recorded.** Every call that was sent, or failed on the hub (offline, lost, no exit, closed, stopped before sending), appends a `computer.exec` event: bot, computer, run, `argv` and `cwd` cut to 4096 bytes together with `cut` set when something was left out, the profile sent, the exit code or error kind, `stoppedBy`, the duration, and the byte counts of stdout and stderr, never the output. It also has `tool` (`exec`, `read`, `write` or `job`; absent in a record written before these tools, which is an `exec`) and, for a write, `stdinBytes` (the content's byte count, never the content). A call refused before the hub (no grant, unknown computer, a write under `observe`, a write over 1 MiB, a fifth long job, another bot's job id) is not recorded.
- **A long job's two records.** The tool writes a record when the job starts and another when it ends, both with `tool: "job"` and the same `jobId` (the hub's id, a UUID). **The start record is marked by `started: true`** (decision of #370): the job is running, its exit and error are null and its duration 0. The end record has no `started` and carries the exit or the error (`lost`, `no-exit`, `closed`), `stoppedBy`, the duration and the byte counts of everything the job wrote. So a job that Alfred's restart ended has its start record and no end record. A field was chosen over a new `error` value (`error: "started"`) because an app built before this reads `error` as a closed set and would fail to decode an event with a value it does not know, while it ignores a key it does not know. The app decodes the event and ignores it; its shape is in [fixtures/api](../fixtures/api/README.md).

## Limits, together

| Limit | Value | Defined in |
|---|---|---|
| POST body of `/runner/results` | 1 MiB | `MAX_RESULTS_BYTES`, `protocol.ts` |
| Keep-alive interval | 15 s | `KEEP_ALIVE_MS`, `protocol.ts` |
| Reconnect window | 60 s | `RECONNECT_WINDOW_MS`, `protocol.ts` |
| Cancel grace | 10 s | `CANCEL_GRACE_MS`, `protocol.ts` |
| Job timeout, output cap | up to 6 h, up to 16 MiB | `MAX_TIMEOUT_MS`, `MAX_OUTPUT_CAP_BYTES`, `protocol.ts` |
| `stdin` of a job, decoded | 1 MiB | `MAX_STDIN_BYTES`, `protocol.ts` |
| Bytes unread on a stream before it is dropped | 4 MiB | `MAX_UNREAD_BYTES`, `hub.ts` |
| Live long jobs per bot | 4 | `MAX_LIVE_LONG_JOBS`, `hub.ts` |
| An ended long job stays readable | 1 h | `ENDED_JOB_RETENTION_MS`, `hub.ts` |
| Output Alfred keeps of a long job, cut from the front | 1 MiB | `LONG_JOB_OUTPUT_KEEP_BYTES`, `hub.ts` |
| `computer_start` timeout: default, at most | 1 h, 6 h | `computer-exec-tools.ts` |
| `computer_read`: default, at most | 64 KiB, 256 KiB | `computer-exec-tools.ts` |
| `computer_write` content | 1 MiB | `WRITE_MAX_BYTES`, `computer-exec-tools.ts` |
| `computer_exec` timeout: default, at most | 120 s, 30 min | `computer-exec-tools.ts` |
| `computer_exec` output cap, and what a result returns per stream | 1 MiB, last 32 KiB | `computer-exec-tools.ts` |
| `argv` and `cwd` of a recorded call, together | 4096 bytes | `MAX_COMPUTER_EXEC_RECORDED_BYTES`, `schema.ts` |

## What is refused

A computer device on any route but the two (403); an app or trigger device on the two (403); a runner route without the computer role and a device id on Alfred's socket (403); a computer role on any other socket route (403); a body over 1 MiB (413); a batch that does not fit the schema (400); a batch that skips ahead (409); a job for a computer with no stream (rejected, not queued).
