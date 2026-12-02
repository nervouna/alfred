# Runner

The runner is a small program that runs on a computer of the owner's, pairs with Alfred as a device with the role `computer`, runs the jobs Alfred sends it and reports what they print and how they ended. It dials out: it holds a request stream open to Alfred's workbench and posts its results back, so the computer needs no inbound port and Alfred holds no credential for it. The protocol is [docs/computers.md](../docs/computers.md); the examples are [fixtures/runner/](../fixtures/runner/README.md).

It is standalone: Node 24, `node:` built-ins only, TypeScript run directly. Nothing in `runner/` imports from `src/` or from any package (a test checks every import). It is not part of Alfred's image.

Installing it on a machine (a service on Linux, a LaunchAgent and containers on the Mac) is items 4 and 5 of [B5 (#354)](https://github.com/nervouna/alfred/issues/354). The process-group executor here is the generic one those items replace, behind the `Executor` interface in `executor.ts`.

## Run it against a local Alfred

1. Start the local stack with scratch directories, as its header in `scripts/app-dev.ts` says (`ALFRED_STATE_DIR`, `ALFRED_WORKSPACE`, an API key). It listens on `127.0.0.1:8787` with no Access check and holds the job hub.
2. Pair a computer, with the same `ALFRED_STATE_DIR` and the three pairing variables of `pair` set (placeholders do for the Access token locally), and keep the JSON it prints:

   ```sh
   node src/cli.ts pair --computer --name laptop --json
   ```

3. Write a config file and make it private: the runner refuses a file that group or others can read.

   ```json
   {
     "pairing": { "version": 1, "server": "http://127.0.0.1:8787", "access": { "clientId": "...access", "clientSecret": "..." }, "device": { "id": "...", "token": "..." } },
     "workRoot": "/absolute/path/to/a/scratch/directory",
     "unenforcedProfiles": true
   }
   ```

   ```sh
   chmod 600 runner.json
   node runner/runner.ts --config runner.json
   ```

`pairing` is the JSON as `pair --computer --json` printed it. `workRoot` is an absolute directory that exists; job working directories resolve inside it. `unenforcedProfiles` (default false) is for local tests only: without it the runner refuses every job (see "Profiles, failing closed" below). Optional limits: `outageQueueBytes` (output held across all jobs while results cannot be posted, default 8 MiB) and `backoffCeilingMs` (the longest wait between reconnects, default 60 000). The server must be `https:`; `http:` is accepted only for `127.0.0.1`, `::1` and `localhost`. A missing or invalid file stops the runner with a line that names the field and never quotes a value.

## What it does

- **Stream.** `GET /api/runner/stream` with the device token and the Access service token headers. It parses every line with its own validator (`protocol.ts`) and logs and skips a line that does not parse. It treats a stream that is silent for three `keepAliveMs` as dead. It reconnects with exponential backoff and jitter up to the ceiling; the backoff starts over after a stream stayed up for a minute.
- **Results.** One batch at a time to `POST /api/runner/results`, with a boot id chosen at each start and `seq` from 1. The first batch built after every connect starts with a `report` of the live job ids. A batch is repeated, unchanged, until it is acknowledged. A `duplicate` answer moves on; a 409 sends the batch again as `expectedSeq` (or, when that is the number it already had, under a new boot id). Batches are kept near half the body limit and split large output. Results are posted only while a stream with its greeting is up.
- **Profiles, failing closed.** Every `exec` carries a `profile` (`observe` or `operate`). An executor declares the profiles it enforces (`enforces` in `executor.ts`); the generic process-group executor enforces none. The runner therefore refuses every job, without starting it, with exit 126 and one line on stderr saying the profile is not enforced, unless the config sets `unenforcedProfiles: true`. That setting is for local tests only: it runs jobs with no confinement to their profile. Enforcing executors come with items 4 and 5 of B5.
- **Jobs.** `exec` runs `argv` without a shell (with `stdin`, when it has one, written to the process and closed; a job refused for its profile never has it written), in a new process group, with `PATH`, `HOME` (the work root) and `LANG` only. A `cwd` that resolves, after symlinks, outside the work root, or does not exist, is not started: the job exits 126 with one line on stderr. A timeout, a `cancel` or the output cap sends SIGTERM to the group, then SIGKILL after a 2 s grace; the exit carries `stoppedBy`. The cap is reached when a job writes a byte beyond `outputCapBytes`: what fits is kept, the rest dropped, the job stopped and the exit `truncated`. When the first process exits and others of its group live on, the group is killed at once and the exit is reported after the pipes close (at most 1 s).
- **Outages.** Output and exits wait in memory. Output past `outageQueueBytes` across all jobs is dropped, and from then on all of that job's output is dropped, so what is sent has no hole; its exit says `truncated`. Exits are always kept.

On SIGTERM or SIGINT the runner stops its jobs and exits; it reports no exit for them.

## Tests

`npm test` runs `runner/**/*.test.ts` with the rest: fixtures, config, the executor against real process trees, and the whole runner against a stand-in server (`standin.ts`). `src/computers/runner.test.ts` runs the runner as a child process against Alfred's real hub.
