# Alfred

[![CI](https://github.com/nervouna/alfred/actions/workflows/ci.yml/badge.svg)](https://github.com/nervouna/alfred/actions/workflows/ci.yml)
[![iOS](https://github.com/nervouna/alfred/actions/workflows/ios.yml/badge.svg)](https://github.com/nervouna/alfred/actions/workflows/ios.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Alfred](docs/images/banner.jpg)

A personal research assistant: web research, material collection and file organization, driven by the Claude Agent SDK. The owner talks to it through a native iOS app, which pairs with the workbench and reaches Alfred through it. Alfred itself listens on a local Unix socket only, so it opens no port.

| Chat | Documents | Ideas | Memory |
| --- | --- | --- | --- |
| ![A research request and Alfred's reply with a delivered brief](docs/images/chat.jpg) | ![The delivered brief opened as a document](docs/images/document.jpg) | ![Tasks Alfred suggests on its own](docs/images/ideas.jpg) | ![Alfred's long-term memories about the owner](docs/images/memory.jpg) |

## Status

The [Home service](docs/home.md) is an opt-in path for a stopped-source handover. It keeps the paired app and uses Pi Durable for bounded text chat. The container and `npm start` instructions below describe the original installation.

Alfred is a personal project, built for one owner and run by its author every day. It is open source so others can read, borrow from or run it, but it is not a hosted product: running your own takes a Linux host (or a Mac), an Anthropic API key, a domain behind Cloudflare Access for the workbench, and an Apple developer account to install the app. The app's interface is in Chinese. Expect things to change without notice; there are no releases with upgrade paths yet.

## How it is built

Codex maintains Alfred under #239 using `deliver` in Persistent mode. Issues and pull requests track decisions and acceptance evidence. Every change needs independent approval of the final commit. See [AGENTS.md](AGENTS.md) for maintenance rules, [docs/](docs/) for design notes, [CONTRIBUTING.md](CONTRIBUTING.md) to report a bug or send a fix, and [SECURITY.md](SECURITY.md) for security problems.

## Requirements

- Node.js 24+ (runs TypeScript directly, no build step)
- The Alfred app (`ios/`), paired with the workbench ([docs/workbench.md](docs/workbench.md)), to talk to it
- An Anthropic API key in `ALFRED_ANTHROPIC_API_KEY`. Give Alfred a key of its own, in a Console workspace with a spend limit, so a leaked key costs at most that limit and can be revoked without touching anything else
  - or, with `ALFRED_PROVIDER=deepseek`, a DeepSeek API key in `ALFRED_DEEPSEEK_API_KEY` instead ([Provider](#provider))
  - or, with `ALFRED_PROVIDER=openai`, an OpenAI API key in `ALFRED_OPENAI_API_KEY` instead
- Optional, for image generation: the [`mmx`](https://www.npmjs.com/package/mmx-cli) CLI with a MiniMax Token Plan key in `~/.mmx/config.json` or `$MMX_CONFIG_DIR/config.json` (check with `mmx quota show`)

## Usage

```bash
npm install
npm run setup:pdf  # one-time: download Chrome Headless Shell (~99 MB) for PDF rendering
npm start          # run the assistant: the agent behind the command API, and memory scans
npm run status     # whether it runs: its API socket and its last heartbeat
```

`npm start` needs the command API, the only way in, and refuses to start with `ALFRED_API_SOCKET=off`. The owner is whoever holds a paired device; Alfred has no other login. Do not start a second `npm start` against the same state dir while Alfred runs: it would take over the command socket and run tasks on the same sessions.

## Run in a container (Linux)

`Containerfile` builds an image with Node 24, Chrome Headless Shell, CJK fonts and the `mmx` CLI. `deploy/alfred.container` runs it as a rootless podman Quadlet: the state dir and workspace are bind mounts under `~/data/`, the API key and the mmx config are podman secrets, and logs go to the journal. Use a dedicated, unprivileged user with lingering enabled (`loginctl enable-linger <user>`), and run everything below as that user:

```bash
git clone https://github.com/nervouna/alfred ~/alfred && cd ~/alfred
podman build -t localhost/alfred:latest .
mkdir -p ~/data/state ~/data/workspace
read -rs KEY && printf %s "$KEY" | podman secret create alfred_anthropic_api_key - && unset KEY   # paste the key, Enter
podman secret create alfred_mmx_config /path/to/mmx/config.json
install -Dm644 deploy/alfred.container ~/.config/containers/systemd/alfred.container
systemctl --user daemon-reload && systemctl --user start alfred
```

- Then set up the workbench and pair the app ([docs/workbench.md](docs/workbench.md)). Update with `deploy/update.sh`, logs with `journalctl --user -u alfred -f`; the container restarts 30 s after any exit and starts at boot.
- Keep the installed `alfred.container` identical to the repo's: `update.sh` stops when they differ. Settings for your host go in a Quadlet drop-in, which podman merges into the unit, and need `update.sh --restart` to take effect:

  ```bash
  mkdir -p ~/.config/containers/systemd/alfred.container.d
  cat > ~/.config/containers/systemd/alfred.container.d/host.conf <<'EOF'
  [Container]
  # Your time zone: a drop-in's TZ replaces the Quadlet's default.
  Environment=TZ=Europe/Berlin
  EOF
  systemctl --user daemon-reload
  ```

## Backups

`deploy/alfred-backup.container` and `deploy/alfred-backup.timer` back up `~/data/state`, `~/data/workspace` and `~/data/workbench-app` once a day with [restic](https://restic.net), encrypted on the host, to an S3-compatible bucket such as Cloudflare R2. The data is mounted read-only and Alfred keeps running. Each run backs up, keeps 7 daily, 4 weekly and 6 monthly snapshots (`restic forget --prune`), reads back a tenth of the data (`restic check`) and writes `~/data/backup/status.json`: `ok`, `lastRun` and `error` for the last run, `lastSuccess`, `snapshot`, `files`, `bytes`, `added` and `repoBytes` for the last good one. A failed run fails the unit, so it shows in `systemctl --user --failed` and `journalctl --user -u alfred-backup`. `memory.lock`, `memory-scan.lock`, `*.tmp`, the API socket and the recreated `workspace-plugin/` are left out.

### Set up

1. Create the bucket and a key that reaches only it. In the Cloudflare dashboard, under R2 Object Storage: **Create bucket** (any name, default location and storage class). Then **Manage API tokens** → **Create Account API token**: permission **Object Read & Write**, **Apply to specific buckets only** with that bucket, TTL forever. The page shows the token once: keep the **Access Key ID**, the **Secret Access Key** and the S3 endpoint, `https://<account id>.r2.cloudflarestorage.com`.
2. Make a long random repository password in your password manager and keep it there. restic encrypts everything with it: without it the backups cannot be read, and nobody can recover it.
3. As Alfred's host user, store the three secrets (each `read` waits for a paste and Enter) and the repository:

   ```bash
   read -rsp "R2 Access Key ID: " V && echo && printf %s "$V" | podman secret create alfred_backup_key_id - && unset V
   read -rsp "R2 Secret Access Key: " V && echo && printf %s "$V" | podman secret create alfred_backup_secret_key - && unset V
   read -rsp "restic password: " V && echo && printf %s "$V" | podman secret create alfred_backup_password - && unset V
   install -Dm600 /dev/null ~/.config/alfred/backup.env
   echo 'RESTIC_REPOSITORY=s3:https://<account id>.r2.cloudflarestorage.com/<bucket>' > ~/.config/alfred/backup.env
   ```

4. Install the units, run the first backup (it creates the repository) and turn on the timer:

   ```bash
   install -m644 deploy/alfred-backup.container ~/.config/containers/systemd/
   install -Dm644 deploy/alfred-backup.timer ~/.config/systemd/user/alfred-backup.timer
   systemctl --user daemon-reload
   systemctl --user start alfred-backup && cat ~/data/backup/status.json
   systemctl --user enable --now alfred-backup.timer
   ```

From then on `deploy/update.sh` compares the installed copies with `deploy/`, the same way as `alfred.container`. `systemctl --user list-timers alfred-backup` shows the next run.

### Restore

`deploy/restic.sh` runs restic with the same image, secrets and repository; its `/restore` is `$RESTORE_DIR` on the host (default `~/restore`):

```bash
deploy/restic.sh snapshots
RESTORE_DIR=~/restore deploy/restic.sh restore latest --target /restore   # or a snapshot id instead of latest
```

The files land under `~/restore/data/state`, `~/restore/data/workspace` and `~/restore/data/workbench-app`. To bring a deployment back, on the old host or a new one set up as above (secrets, `backup.env`, no running Alfred), stop Alfred (`deploy/update.sh --stop`), move those three directories to `~/data/`, and start it. The event log goes back to the snapshot's: force-quit the app and open it again, so it replays the restored log from the start.

To test a restore without touching the deployment, restore into a scratch directory and compare it with the live data; only what changed since the snapshot should differ:

```bash
RESTORE_DIR=~/restore-test deploy/restic.sh restore latest --target /restore
diff -rq ~/restore-test/data/workspace ~/data/workspace; diff -rq ~/restore-test/data/state ~/data/state | grep -v -e '/api' -e workspace-plugin
rm -rf ~/restore-test
```

## Talking to Alfred

Send a task as text. Photos and files go with a message (the app uploads them to `~/Alfred/inbox/<date>/` first); files sent without text are attached to the next text message. Replies stream in as they are written. Long results arrive as Markdown files, a report with charts as an HTML file the app opens in a sandbox, a PDF only when you ask for one. A delivered file is a document with a version per delivery, open to annotations ([docs/documents.md](docs/documents.md)).

One task runs at a time, and a message sent during it steers it ([docs/api.md](docs/api.md)). Slash commands:

| Command | Effect |
| --- | --- |
| `/new` | start a new session (drops the conversation context; `/resume` brings it back) |
| `/resume` | switch back to the previous session for the next task; send it again to switch back |
| `/stop [run id]` | interrupt the turn the agent is on; with a run id, stop only that background subagent, task run or revision run, live or queued |
| `/model [sonnet\|opus\|haiku]` | show or switch the model; default `sonnet` |
| `/memory` | list long-term memories |
| `/status` | model, session age, spend against the daily cap, current and queued runs, active tasks with their next run |
| `/help` | command list |

The app's chat menu offers `/new`, `/resume`, `/model`, `/status` and `/memory` as items, each sending the same text.

Alfred can also ask a question mid-run, with a few options, instead of guessing. Recurring work is set up as tasks ([docs/tasks.md](docs/tasks.md)), and Alfred suggests tasks of its own as ideas ([docs/ideas.md](docs/ideas.md)).

## Command API

Everything the app does goes through one local API on a Unix socket (`ALFRED_API_SOCKET`, mode 0600); the workbench forwards the app's requests to it. `POST /commands` takes one command as JSON, `POST /uploads?name=` saves a file into the inbox, `GET /events` streams the event log and live events, `GET /speech/<message id>` answers a reply as MP3 (below), `GET /health` answers `{"ok": true, "lastEventId": <n>}`. The contract is `src/api/schema.ts`, tested against `fixtures/api/` on both the Node and the Swift side; semantics are in [docs/api.md](docs/api.md).

```bash
node src/cli.ts api send "text"          # also: upload <file>, stop <run id>, events [--after <id>] [--follow]
curl --unix-socket "$STATE_DIR/api/alfred.sock" -N http://localhost/events
```

### Speech

`GET /speech/<message id>` (the app's `GET /api/speech/<message id>`, for any device but a trigger device) returns `audio/mpeg` for one of Alfred's replies, made with MiniMax's `speech-2.8-hd` through the `mmx` CLI (`ALFRED_MMX_BIN`) on the owner's own plan. The request carries nothing but the id: the text is derived from the stored reply (`src/spoken-text.ts`, a port of the app's `SpokenText`, held to it by `fixtures/speech/spoken-text.json`), at most 2,000 characters, and is the only thing sent to MiniMax. The voice is the `speechVoice` setting (changed with `settings.update`, read at each request), one voice for every language in the reply: one of the ten Mandarin voices of `SPEECH_VOICES` in `src/speech.ts`, which `GET /api/settings` carries as `speechVoices`; the default is `SPEECH_VOICE` (`Chinese (Mandarin)_Radio_Host`).

A reply is synthesized once per voice: concurrent requests for a message in one voice share one call, the MP3 is kept in `…/speech/` under a name made of the message id and the voice (at most 200 files in all voices, the oldest go first) and served from there, also after a restart. A failed call is not cached and not retried by the server, since MiniMax bills every request. Answers: 404 for an unknown or inbound id, 422 for a reply with an error or nothing to read, 503 when `mmx` is not set up or fails (the body says which, never the text). The log has one line per synthesis with the id, the character count and the time.

## Configuration

A malformed value of a setting that `src/agent/config.ts` validates stops Alfred at startup with a message naming the variable.

The variables are defaults. The app can override `ALFRED_MAX_BUDGET_USD`, `ALFRED_DAILY_BUDGET_USD`, `ALFRED_MONTHLY_BUDGET_USD`, `ALFRED_SESSION_IDLE_HOURS`, `ALFRED_COMPACT_TOKENS`, `ALFRED_MEMORY_SCAN_MINUTES`, `ALFRED_MEMORY_SCAN_BUDGET_USD` and `ALFRED_IDEAS_AT` while Alfred runs, and the model with `/model`; an override beats the environment, and the environment beats the built-in default.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ALFRED_PROVIDER` | `anthropic` | the provider every model call goes to: `anthropic`, `deepseek` or `openai` ([Provider](#provider)); any other value stops Alfred at start |
| `ALFRED_CHAT_PROVIDER` | `ALFRED_PROVIDER`'s | the provider of the owner's chat with Alfred (its main agent and the subagents it starts); everything else stays on `ALFRED_PROVIDER` ([Provider](#provider)); any other value than the three stops Alfred at start |
| `ALFRED_ANTHROPIC_API_KEY` | required with `anthropic` | Anthropic API key; inherited `ANTHROPIC_*` variables are ignored |
| `ALFRED_DEEPSEEK_API_KEY` | required with `deepseek` | DeepSeek API key |
| `ALFRED_OPENAI_API_KEY` | required with `openai` | OpenAI API key; only Alfred's own process holds it ([Provider](#provider)) |
| `ALFRED_LOG` | `info` | `debug` logs the agent's stderr |
| `ALFRED_MAX_BUDGET_USD` | `10` | spend cap per query, follow-ups and background subagents included |
| `ALFRED_DAILY_BUDGET_USD` | `20` | spend per day (owner's time zone), scheduled runs and idea generations included; once reached, nothing new starts |
| `ALFRED_MONTHLY_BUDGET_USD` | `200` | spend per calendar month: once reached, no new run starts this month |
| `ALFRED_SESSION_IDLE_HOURS` | `4` | idle hours before the next task starts a new session; `0` disables |
| `ALFRED_AUTO_MODE` | `off` | `shadow` runs Alfred's attended chat in the Agent SDK's auto mode for the task, bot, `bot_ask` and computer access proposals, with their cards still deciding ([docs/agent.md](docs/agent.md#auto-mode-in-shadow)); any other value is refused at start and stays `off`; it follows the chat's provider (`ALFRED_CHAT_PROVIDER`, else `ALFRED_PROVIDER`): on `openai` it is always `off`, every tool asks on its card, and on `deepseek` only the groups `ALFRED_AUTO_CLASSIFIER` names may leave their card ([docs/agent.md](docs/agent.md#auto-mode-in-shadow)) |
| `ALFRED_AUTO_CLASSIFIER` | unset | With `ALFRED_AUTO_MODE=shadow`, the card groups that leave their card for the classifier, comma-separated; only `tasks` is known. The classifier's allow runs `task_create`/`task_update` with no card, and a call it is unsure of gets the tool's card ([docs/agent.md](docs/agent.md#auto-mode-in-shadow)); an unknown name is refused at start and ignored |
| `ALFRED_COMPACT_TOKENS` | `100000` | context size at which Claude Code compacts; `0` keeps its own window, else at least 20000 |
| `ALFRED_MMX_BIN` | `$CLAUDE_CONFIG_DIR/skills/mmx/bin/mmx` (`~/.claude/…` when unset) | `mmx` executable for `generate_image` |
| `ALFRED_MEMORY_SCAN_MINUTES` | `60` | interval between memory scans; `0` turns them off (`npm run memory-scan` still works) |
| `ALFRED_MEMORY_SCAN_BUDGET_USD` | `0.1` | spend cap for one scan |
| `ALFRED_IDEAS_AT` | `08:00` | time of the daily idea generation (`HH:MM`); empty turns it off |
| `ALFRED_FRICTION_AT` | empty (off) | time of the daily reading of the conversation for friction (`HH:MM`); not an app setting ([docs/friction.md](docs/friction.md)) |
| `ALFRED_MONTHLY_TASKS` | off | `1` or `true` lets new tasks and changes use a `monthly` schedule; turn it on only when the app on every device decodes it (build 315 fails its whole task list on one); not an app setting ([docs/tasks.md](docs/tasks.md)) |
| `ALFRED_API_SOCKET` | `$STATE_DIR/api/alfred.sock` | the command API's socket; `off` disables the API |
| `ALFRED_WORKBENCH` | off | `on` when a workbench is deployed: the agent is told HTML reports can be read there |
| `ALFRED_WORKBENCH_URL` | none | the workbench's https origin: card links in replies (implies `ALFRED_WORKBENCH=on`) and the server in the pairing QR code; `http://` only on loopback |
| `ALFRED_WORKBENCH_LISTEN` | `127.0.0.1:8787` | the workbench's TCP listener (`host:port`, or `off`) |
| `ALFRED_WORKBENCH_SOCKET` | none | the workbench's Unix socket, the SSH-tunnel fallback |
| `ALFRED_WORKBENCH_STATE` | `$ALFRED_STATE_DIR/app` | the directory of `devices.json` |
| `ALFRED_WORKBENCH_OWNER_EMAIL`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | none | the one email allowed in, the Access team domain, the application's AUD tag |
| `CF_ACCESS_SERVICE_CLIENT_ID`, `CF_ACCESS_SERVICE_CLIENT_SECRET` | none | the app's Access service token; `pair` puts both in the QR code |
| `ALFRED_APNS_KEY_FILE`, `ALFRED_APNS_KEY_ID`, `ALFRED_APNS_TEAM_ID`, `ALFRED_APNS_TOPIC` | none | push: the `.p8` key file, its id, the Apple team id, the app's bundle id; with any one missing push is off and the log names it |

### Images, video and speech through affogato

[affogato](https://github.com/nervouna/affogato) is a remote MCP server (streamable HTTP, bearer token) that generates and edits images, generates video and speech, and answers with URLs under its own `/media/` path. To attach it, add an entry to `$STATE_DIR/mcp-servers.json` (see [docs/agent.md](docs/agent.md#agent-sandbox)); the placeholder host and every price below are examples, to be replaced with the owner's own figures:

```json
{
  "affogato": {
    "type": "http",
    "url": "https://affogato.example/mcp",
    "headers": { "Authorization": "env:AFFOGATO_AUTHORIZATION" },
    "tools": ["generate_image", "edit_image", "generate_video", "get_video", "generate_speech", "list_voices", "server_info"],
    "mediaOrigins": ["https://affogato.example/media/"],
    "spend": {
      "generate_image": { "priceUsd": 0.05, "maxPerRun": 4 },
      "edit_image": { "priceUsd": 0.05, "maxPerRun": 4 },
      "generate_video": { "priceUsd": 1, "maxPerRun": 1 },
      "generate_speech": { "priceUsd": 0.02, "maxPerRun": 4 }
    },
    "timeoutMs": 660000
  }
}
```

- `AFFOGATO_AUTHORIZATION` is set in Alfred's environment to the whole header value, `Bearer <token>`. The file holds no secret.
- `tools` is what chat is offered. `unattended` and `subagents` default to none; name a tool there only when scheduled runs or subagents should generate media, since every call costs money. `get_video` has no `spend` entry on purpose: it only collects a video that `generate_video` already started (and billed).
- `priceUsd` is the owner's estimate per call, recorded in `external-spend.jsonl`; affogato publishes no prices. A tool of a server that charges by what it returns (posts, accounts) can instead have `"perResult": { "data": 0.005, "includes.users": 0.01 }` (paths into the JSON answer; needs `"reserveUsd"`, what one call may cost at most) and `"maxArg": { "max_results": 25 }` (a ceiling on the argument that sets how much it returns). A server entry may have `"maxUsdPerRun"` and `"maxUsdPerMonth"`, which refuse a call that would pass them; then every tool of the server needs a price. See "Spend" in [docs/agent.md](docs/agent.md). `generate_video` is limited to one call per run, so a retry cannot start a second video.
- `timeoutMs` must be above affogato's longest wait: `generate_video` and `get_video` wait up to 600 seconds, and a video not ready by then comes back as a task id for `get_video`.
- `mediaOrigins` lists the URL prefixes (https, a directory path) whose files `save_media` may download; an entry needs it for the generated files to reach the workspace. A run that is offered one of the server's tools gets `save_media`, for those prefixes only. When the server offers `generate_image`, Alfred's own `mmx` image tool is left out of that run.

### Signing in to a server with OAuth

A server that wants an OAuth 2.0 user token (authorization code with PKCE) takes an `oauth` entry instead of an `Authorization` header; the other fields are as above. `redirectUri` is an `https` URL, or `http` on `127.0.0.1` or `localhost`; `clientSecret`, when the app has one, names an environment variable, like a header value, and turns on HTTP Basic client authentication.

```json
{
  "example": {
    "type": "http",
    "url": "https://mcp.example/mcp",
    "tools": ["search"],
    "oauth": {
      "clientId": "my-client-id",
      "authorizeUrl": "https://auth.example/authorize",
      "tokenUrl": "https://auth.example/token",
      "redirectUri": "http://127.0.0.1:8123/callback",
      "scopes": ["profile.read", "offline.access"]
    }
  }
}
```

- `node src/cli.ts mcp-login example` prints the authorization URL and asks for the address the browser ends on after you sign in (nothing listens on a port, so the page it lands on may fail to load: copy the address anyway). `node src/cli.ts mcp-login` lists the servers that use OAuth and whether each is signed in. It works while Alfred runs.
- While `run` is up it refreshes the token before it lapses. A server with no valid sign-in is left out of runs until you sign in again; the log says so.

### X through its hosted server

[`deploy/mcp-servers.x.json`](deploy/mcp-servers.x.json) is the entry for X's own MCP server, complete except for `clientId`. X charges per post and account returned, so you need a developer app with credits and a spending limit of its own.

1. In X's developer console, turn on OAuth 2.0 for the app: type **Native App**, callback `http://127.0.0.1:8080/callback`. Copy the OAuth 2.0 client id; a Native App has no secret.
2. Add the entry to `$STATE_DIR/mcp-servers.json` with that client id.
3. Run `node src/cli.ts mcp-login x`. X keeps one sign-in per app and user: signing in elsewhere with the same app ends Alfred's.

- **What it may do.** Scheduled runs read and add bookmarks. Removing a bookmark and changing who is in a List happen only in a chat. Creating or changing a List and posting wait for your tap on a card. The scopes leave out direct messages, likes, mutes, blocks and media, so no change of the tool lists reaches those. A server with 101 tools offers only the ones named.
- **Alfred's chat gets these tools too,** not only a bot whose `tools` name `mcp__x`.
- **Prices** are X's published ones, taken high where a call could fall under two of them: your own Lists and mentions cost less than what is recorded for them, and a post is recorded at the price of one with a link. `get_usage_credits` gives the real balance.
- **`maxArg` keeps a page small,** for the bill and because Claude Code hands an answer over its size limit to the agent as a file it cannot read.

### State

| Path | Content |
| --- | --- |
| `$XDG_STATE_HOME/alfred/` (default `~/.local/state/alfred/`, override with `ALFRED_STATE_DIR`; `…` below) | `agent-state.json` (the owner's record: sessions, model, spend, per-model unit prices, deliveries since the last message), `settings.json` (the owner's overrides of the settings, nothing else), `mcp-servers.json` (optional, written by the owner only: the external MCP servers and the tools each is offered to chat, unattended runs and subagents, and the tools of `confirm` whose every call waits for the owner's tap on a card showing the whole call, and the tools of `include` whose calls always carry the owner's listed values in a named argument; [docs/agent.md](docs/agent.md#agent-sandbox)), `mcp-oauth/<server>.json` (the OAuth token of an external server, written by `mcp-login` and the refresh; the folder is mode 700, the files mode 600, and both are in the backup), `memory-scan.json`, `ideas-schedule.json`, `friction.json` (the friction ledger and how far the event log was read for it, mode 600, private: it quotes conversations; [docs/friction.md](docs/friction.md)), `friction-schedule.json`, `memory.lock`, `memory-scan.lock`, `events/events.jsonl` (the append-only event log, kept for good), `speech/` (the MP3s of replies read aloud, 200 at most), `api/alfred.sock`; files are mode 600 |
| `…/workbench/` | what the workbench reads: `runs.jsonl`, `external-spend.jsonl` (the estimated cost of calls to external tools, append-only, outside the caps), `runs/<id>.json` (kept 30 days), `status.json` (heartbeat), `alfred.log` (rotated at 5 MB), and `tasks.json`, `ideas.json`, `documents.json`, `settings.json` (the effective settings, which the workbench cannot work out for itself), `models.json` (the model of each tier on the chat's and the instance's provider, written by the same store at startup), each written only by its store, and `trash.json` (the time the sweep first saw each file in `.trash/`), written only by the sweep |
| `…/workbench/versions.git/` | the workspace's git history (mode 700), a git dir outside the workspace, so the workspace holds no `.git` ([docs/documents.md](docs/documents.md)) |
| `…/claude/` | isolated Claude Code config dir: session transcripts, used for resume |
| `…/workspace-plugin/` | the `workspace` skills plugin, recreated at startup |
| `…/{account,sync,context-tokens}.json` | what the retired WeChat bot kept; nothing reads them |
| `$ALFRED_WORKBENCH_STATE` (default `…/app/`) | `devices.json` (each device with the SHA-256 of its token, never the token, and its push registration), `push-cursor.json`; directory mode 700, file 600 |
| `~/Alfred/` (override with `ALFRED_WORKSPACE`) | the workspace: `ALFRED.md`, `inbox/`, `reports/` (a task's in `reports/tasks/<task id>/`), `notes/`, `images/`, `memory/`, `skills/`, `.trash/` (emptied: a file is removed 30 days after Alfred first sees it there) |
| `$XDG_CACHE_HOME/alfred/ms-playwright/` | Chrome Headless Shell for PDF rendering |

### Provider

Every model call (chats, tasks, revisions, asks, subagents, the memory scan, the friction and ideas runs, and Claude Code's own helper calls) goes to the provider `ALFRED_PROVIDER` names, except the owner's chat with Alfred when `ALFRED_CHAT_PROVIDER` names another: then that chat's runs, the subagents they start and their helper calls go there, and a bot's chat stays on `ALFRED_PROVIDER`. Each query is on one provider and carries only that one's key and address. Its profile is in `src/agent/config.ts` (`PROVIDERS`): the key variable, a base URL and a model ID for each tier.

| Provider | Key | Endpoint | `opus`, `sonnet`, `haiku` |
| --- | --- | --- | --- |
| `anthropic` (default) | `ALFRED_ANTHROPIC_API_KEY` | Anthropic's API | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` |
| `deepseek` | `ALFRED_DEEPSEEK_API_KEY` | `https://api.deepseek.com/anthropic` | `deepseek-flash` for all three |
| `openai` | `ALFRED_OPENAI_API_KEY` | OpenAI's Responses API, through Alfred's translator | `gpt-6.3-astra`, `gpt-6.3-astra`, `gpt-6-luna` |

OpenAI serves no Messages endpoint, so with `openai` Alfred translates: its own process runs a server on `127.0.0.1` that turns each of Claude Code's requests into one to OpenAI's Responses API and the answer back, adding the key itself; Claude Code is given the server's address and a placeholder key ([docs/agent.md](docs/agent.md#agent-sandbox)). Claude Code's helper calls (WebFetch's summaries among them) run on the `haiku` tier's model. Auto mode's classifier does not run on it, and a whole PDF is read as page images, as on `deepseek`.

The tiers keep their names in `/model`, tasks and bots; replies and run records name the real ID. A missing key of either chosen provider stops Alfred at start. To switch, set `ALFRED_PROVIDER` (and the provider's key) and restart Alfred; to switch back, unset it or set it to `anthropic` and restart. The first message of each chat after a switch starts a new session ([docs/agent.md](docs/agent.md#sessions-and-context)).

Spend is model spend: what the provider charges for model calls, which run cards, `/status`, the run log, `spend_query`, the per-run cap and the daily and monthly caps count. Spend outside model calls (X, media) is recorded apart. Anthropic's models are priced at Claude Code's list prices. A provider whose models Claude Code has no price for has price rows in its profile (`src/agent/pricing.ts`): per model, USD per million input, output, cache-read and cache-write tokens, with peak rates and the UTC weekdays and hours they apply to. Every query on that provider hands the rows to the SDK as host-managed `modelPricing` (`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1` and `--managed-settings`), each at the rate in force when the query starts, and the SDK prices the query at them. A query that starts within 60 minutes before a peak window is priced at peak rates (`PEAK_LEAD_MINUTES`), since the SDK takes one price document per query and cannot switch at the boundary: Alfred over-records a few cents near the start of a window rather than under-record. A query that runs past the end of a window keeps its peak rate, and Chinese public holidays count as ordinary days, so DeepSeek's figures can differ from its bill by that much. Claude Code adds $0.01 for each web search even on a provider's row, and DeepSeek bills none: Alfred puts the profile's per-search price in its place in every result before it records the cost, but the per-run cap, which the SDK enforces, still counts the $0.01.

## Layout

```
src/cli.ts          run | status | setup-pdf | pdf | memory-scan | friction | workbench | apns-test | pair | devices | api
src/channels.ts     the app channel boundary and the recording of every message as an event
src/daily.ts        the daily clock the idea generation and the friction reading share
src/events.ts       the append-only event log clients read
src/runs.ts         run ids and records, the heartbeat the workbench reads
src/api/            the client API: schema, the Unix-socket server, the client behind `api`
src/agent/          the Agent SDK handler (intake queue, routing, stop), questions, guard, rules, skills, tools, sessions, memory;
                    openai/ the Messages-to-Responses translator and its loopback server
src/computers/      the computer channel: protocol, job hub, a fake runner for tests
src/documents/      workspace versions in git, the document store, the document commands
src/friction/       the friction ledger, what a reading reads, its prompt and checks, its daily schedule and the counts `friction` prints
src/ideas/          the idea store, its commands, archiving, generation and its daily schedule
src/settings/       the settings store (the owner's overrides over the environment) and its command
src/tasks/          schedule arithmetic, the task store, the task commands
src/workbench/      the read-only workbench: server, Access check, pages, pairing, forwarding to the API, push
plugin/             the baked skills plugin `alfred`
scripts/            app-dev, agent-smoke, handler-smoke, local-stack
deploy/             Quadlet units, update.sh and the backup for the container host
fixtures/api/       the client contract's examples
fixtures/runner/    the computer channel's message examples
ios/                the native client (ios/README.md)
```

## Development

```bash
npm run check                       # type-check
npm test                            # unit tests
```

For local model tests, start with `ALFRED_DEEPSEEK_API_KEY` already exported. Both smokes make paid requests. The first uses the chat profile and the second exercises the real handler through the command API. Setting both profiles overrides any inherited chat selection and runs every tier on DeepSeek Flash.

```bash
(
  set -e
  scratch=$(mktemp -d /tmp/alfred-dev.XXXXXXXX)
  trap 'rm -rf "$scratch"' EXIT
  export ALFRED_STATE_DIR="$scratch/state" ALFRED_WORKSPACE="$scratch/workspace"
  mkdir "$ALFRED_STATE_DIR" "$ALFRED_WORKSPACE"
  export ALFRED_PROVIDER=deepseek ALFRED_CHAT_PROVIDER=deepseek
  npm run smoke -- --model haiku "Reply with OK"
  npm run handler-smoke -- api
  node scripts/app-dev.ts --port 8787
)
```

Ordinary `app-dev` runs the real handler and workbench on loopback without the Access check. Keep the printed simulator pairing private. Messages can incur model charges. Press Ctrl-C to stop the stack. The subshell removes the scratch state and workspace on exit, including the pairing. Use scratch paths for `npm run memory-scan` too.

To test other [profiles](#provider), change the exports and supply each selected provider's key once. With `ALFRED_CHAT_PROVIDER` unset, chat follows `ALFRED_PROVIDER`, which defaults to `anthropic`.

- The iOS client builds with Xcode 27 and XcodeGen; `ios/README.md` covers the build, the tests and the phone install.

## Docs

[api](docs/api.md) (the app channel, command API, event stream, steering and stopping), [workbench](docs/workbench.md) (pages, device pairing, push, host setup), [agent](docs/agent.md) (sessions, memory, `ALFRED.md` rules, skills, sandbox, spend), [subagents](docs/subagents.md), [tasks](docs/tasks.md), [documents](docs/documents.md), [ideas](docs/ideas.md), [friction](docs/friction.md) (the ledger of what went wrong for the owner), [computers](docs/computers.md) (the channel a paired computer's runner holds open to Alfred, and the tools that use it).

## License

MIT, see `LICENSE`.
