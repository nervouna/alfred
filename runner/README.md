# Runner

The runner is a small program that runs on a computer of the owner's, pairs with Alfred as a device with the role `computer`, runs the jobs Alfred sends it and reports what they print and how they ended. It dials out: it holds a request stream open to Alfred's workbench and posts its results back, so the computer needs no inbound port and Alfred holds no credential for it. The protocol is [docs/computers.md](../docs/computers.md); the examples are [fixtures/runner/](../fixtures/runner/README.md).

It is standalone: Node 24, `node:` built-ins only, TypeScript run directly. Nothing in `runner/` imports from `src/` or from any package (a test checks every import). It is not part of Alfred's image.

Installing it on a machine is item 4 of [B5 (#354)](https://github.com/nervouna/alfred/issues/354) for Linux (see "Install on Linux" below) and item 5 for the Mac (a LaunchAgent and a container per job; see "Install on a Mac" below). The process-group executor in `executor.ts` is the generic one, which enforces no profile; the enforcing executors sit behind the same `Executor` interface (`linux/executor.ts`, `mac/executor.ts`).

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

`pairing` is the JSON as `pair --computer --json` printed it. `workRoot` is an absolute directory that exists; job working directories resolve inside it. `executor` (default `"process-group"`) is `"process-group"`, `"systemd"` or `"container"`; `"systemd"` is refused at start off Linux and `"container"` off macOS, and both together with `unenforcedProfiles`. `folders` (only with `"container"`, default none) is a list of `{ "name", "path" }` the owner writes, mounted read-only into every job at `/mnt/<name>` (see "Install on a Mac"). `unenforcedProfiles` (default false) is for local tests only: with the process-group executor and without it the runner refuses every job (see "Profiles, failing closed" below). Optional limits: `outageQueueBytes` (output held across all jobs while results cannot be posted, default 8 MiB) and `backoffCeilingMs` (the longest wait between reconnects, default 60 000). The server must be `https:`; `http:` is accepted only for `127.0.0.1`, `::1` and `localhost`. A missing or invalid file stops the runner with a line that names the field and never quotes a value.

## What it does

- **Stream.** `GET /api/runner/stream` with the device token and the Access service token headers. It parses every line with its own validator (`protocol.ts`) and logs and skips a line that does not parse. It treats a stream that is silent for three `keepAliveMs` as dead. It reconnects with exponential backoff and jitter up to the ceiling; the backoff starts over after a stream stayed up for a minute.
- **Results.** One batch at a time to `POST /api/runner/results`, with a boot id chosen at each start and `seq` from 1. The first batch built after every connect starts with a `report` of the live job ids. A batch is repeated, unchanged, until it is acknowledged. A `duplicate` answer moves on; a 409 sends the batch again as `expectedSeq` (or, when that is the number it already had, under a new boot id). Batches are kept near half the body limit and split large output. Results are posted only while a stream with its greeting is up.
- **Profiles, failing closed.** Every `exec` carries a `profile` (`observe` or `operate`). An executor declares the profiles it enforces (`enforces` in `executor.ts`); the generic process-group executor enforces none, and the systemd executor enforces `observe` while its job socket exists. The runner refuses a job under any other profile, without starting it, with exit 126 and one line on stderr saying the profile is not enforced, unless the config sets `unenforcedProfiles: true`. That setting is for local tests only: it runs jobs with no confinement to their profile.
- **Jobs.** `exec` runs `argv` without a shell (with `stdin`, when it has one, written to the process and closed; a job refused for its profile never has it written), in a new process group, with `PATH`, `HOME` (the work root) and `LANG` only. A `cwd` that resolves, after symlinks, outside the work root, or does not exist, is not started: the job exits 126 with one line on stderr. A timeout, a `cancel` or the output cap sends SIGTERM to the group, then SIGKILL after a 2 s grace; the exit carries `stoppedBy`. The cap is reached when a job writes a byte beyond `outputCapBytes`: what fits is kept, the rest dropped, the job stopped and the exit `truncated`. When the first process exits and others of its group live on, the group is killed at once and the exit is reported after the pipes close (at most 1 s).
- **Outages.** Output and exits wait in memory. Output past `outageQueueBytes` across all jobs is dropped, and from then on all of that job's output is dropped, so what is sent has no hole; its exit says `truncated`. Exits are always kept.

On SIGTERM or SIGINT the runner stops its jobs and exits once each has ended; it reports no exit for them.

## Tests

`npm test` runs `runner/**/*.test.ts` with the rest: fixtures, config, the executor against real process trees, and the whole runner against a stand-in server (`standin.ts`). `src/computers/runner.test.ts` runs the runner as a child process against Alfred's real hub.

## Install on Linux

For a machine with systemd 252 or later, cgroup v2 and `setpriv`. [docs/computers.md](../docs/computers.md#the-linux-runner) says what the units enforce and why a job host exists. Run as root, from a checkout, with a Node 24 binary (the script downloads nothing):

```sh
sudo bash deploy/runner/install.sh --node /path/to/node --config-stdin < pairing.json
```

- `pairing.json` is what `pair --computer --json` printed. It is read from standard input and written to `/etc/alfred-runner/config.json` (mode 0600, owner `alfred-runner`) with `executor: "systemd"` and the work root `/var/lib/alfred-work`; the script prints nothing of it.
- Without `--config-stdin` an existing config is kept. With neither, the units are installed, the service is not started, and the script says so.
- Running it again updates `/opt/alfred-runner` (the `runner/` files without their tests, and the node binary), the units and the config, and restarts the runner.
- It checks root, systemd 252 or later, cgroup v2, `/usr/bin/setpriv`, the `systemd-journal` group and the node binary's major version before it changes anything.
- `sudo bash deploy/runner/install.sh --uninstall` stops and removes the units and `/opt/alfred-runner`, and keeps the config, the work root and the two users; `--uninstall --purge` removes those too.

Check that the installed units confine an `observe` job, as the runner's user:

```sh
cd / && sudo -u alfred-runner /opt/alfred-runner/node /opt/alfred-runner/runner/linux/check.ts
```

It prints one line per case and exits non-zero when any fails. CI runs the install, this check, an end-to-end run through the installed service (`runner/linux/e2e.ts`) and the removal on a real systemd (the job `runner`).

### The browser (`alfred-browse`)

`install.sh` always writes `/opt/alfred-runner/bin/alfred-browse`, the launcher of the program in `runner/browser/` ([docs/computers.md](../docs/computers.md#the-browser-program) has the request, the result and what is refused). It runs a headless browser that the installer does not provide:

```sh
sudo bash deploy/runner/install.sh --node /path/to/node --browser /usr/bin/chromium-headless-shell
```

- `--browser <absolute path>` must be an executable that answers `--version`; the script installs no package. On Debian, install `chromium-headless-shell` (the browser; the machine's normal updates keep it current) and `fonts-noto-cjk` (Chinese text in pictures), and pass the path `command -v chromium-headless-shell` prints. Chrome works as well, which is what CI uses.
- The path is kept on later runs without the flag, and forgotten with `--browser none`. Without a browser the launcher exits 4 with `alfred-browse: no browser is installed on this computer`.
- Check it, as the runner's user, inside real `observe` jobs (it prints one line per case, reads the job's peak memory, and fails above 900 MiB):

  ```sh
  cd / && sudo -u alfred-runner /opt/alfred-runner/node /opt/alfred-runner/runner/browser/check.ts --browser /usr/bin/chromium-headless-shell --observe
  ```

  Without `--observe` the same cases run the program directly, on any machine that has a browser binary (`node runner/browser/check.ts --browser <path>`); `--only <text>` runs the cases whose name contains the text.

## Install on a Mac

For an Apple silicon Mac with Apple's `container` installed and its system service running (`container system start`, which the runner never does). [docs/computers.md](../docs/computers.md#observe-on-the-mac) says what a job can reach and why. Run as the owner, not as root, from a checkout, with a Node 24 binary (the script downloads nothing, and the agent runs that binary where it is):

```sh
bash deploy/runner/install-mac.sh --node /path/to/node --config-stdin < pairing.json
```

- `pairing.json` is what `pair --computer --json` printed. It is read from standard input and written to `~/Library/Application Support/Alfred Runner/config.json` (mode 0600, in a directory of mode 0700) with `executor: "container"` and a work root of its own; the script prints nothing of it. A `folders` list already in that config is kept: the owner edits the file to add one, then runs the script again (or restarts the agent).
- It builds the job image (`runner/mac/Containerfile`, with `runner/` as its build context) locally under the runner's own tag, and prints the browser's version the image reports. Running the script again updates that browser too, because it builds the image again. The image holds the program `alfred-browse` (`/opt/alfred-runner/bin/alfred-browse`, which the server calls; the browser is `chromium-headless-shell` in the image). The script also copies `runner/` without its tests to `~/Library/Application Support/Alfred Runner/runner`, and installs and starts the LaunchAgent `io.damao.alfred.runner` (`RunAtLoad`, `KeepAlive`, `ProcessType` `Standard`; its log is `~/Library/Logs/alfred-runner.log`).
- Without `--config-stdin` an existing config is kept; with neither, the program and the image are installed and the agent is not started, and the script says so. Running it again updates the program, rebuilds the image and restarts the agent.
- It checks macOS, not root, the node binary's major version, that `container` is installed and that its system service is running (else it names `container system start`) before it changes anything.
- `bash deploy/runner/install-mac.sh --uninstall` stops and removes the agent, the program, the image and the runner's containers, and keeps the config and the log; `--uninstall --purge` removes those too. With the service off, the image and containers cannot be removed, and it says so.

Folders: add `"folders": [{ "name": "projects", "path": "/Users/<you>/Projects" }]` to the config to let jobs read that directory at `/mnt/projects`. The runner refuses at start a folder that is your home directory or holds it, lies inside `~/.ssh` or `~/Library`, or holds or lies inside the runner's own files.

Check that a Mac confines its jobs (the service running and the image built; it starts and removes containers of its own, whose names no installed runner owns):

```sh
node runner/mac/check.ts
```

`--image <tag>` checks an image built under another tag, so that a build can be checked without touching the installed runner's image: `container build --tag alfred-job-check:scratch --file runner/mac/Containerfile runner`, then `node runner/mac/check.ts --image alfred-job-check:scratch`.

It prints one line per case and exits non-zero when any fails. It is the owner's install step; CI cannot run the VMs, so the tests of `runner/mac/` use a fake `container` program, and CI only checks the installer's syntax.
