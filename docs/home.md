# Home service

The Home profile in [#716](https://github.com/nervouna/alfred/issues/716) combines the app gateway and Core in one service. It keeps the existing paired app API, uses one Pi Durable submission for each admitted text turn and accounts for attempts outside the engine. [#717](https://github.com/nervouna/alfred/issues/717) tracks the separate handover decision.

The original events remain an immutable prefix. A client can verify its last cached event and resume across the boundary. Historical requests never become new work. Model context includes only eligible completed text exchanges from the active conversation on the selected provider. An idle rotation or a different session excludes previous exchanges. Old history remains available to the app.

Typed and dictated text and stop are supported. A bot can take messages only on its existing approved destination. The app can read existing documents, files, runs and catalogs. There is no automatic fallback, upload, scheduled work, tool execution, change to memory or instructions, push or speech synthesis. Keep the original service and timers stopped. Access to personal data, networks, providers and external effects each needs its own grant.

## Build

Use a clean, isolated Linux snapshot of the approved Git tree with Node 24.24.0 and a scratch npm cache populated from the reviewed lock. The package uses indexed source and checks every selected package against that lock. Use a new absolute target outside the checkout. The builder creates a private directory. Grant the service identity traversal and read access to the installation without granting writes. Keep the service definition outside its control.

```sh
export npm_config_cache="$(npm config get cache)"
node --test deploy/home/package.test.mjs
node deploy/home/package.mjs "$target"
node deploy/home/check.mjs "$target"
```

## Stopped source

Stop admissions and all writers. Account for pending work and confirm that schedules are paused. A lock on a local database cannot fence another host.

Use an authorized, initialized restic repository with `RESTIC_REPOSITORY` and an absolute `RESTIC_PASSWORD_FILE` outside the capture. Run `bash deploy/home/capture.sh "$source" "$restored"` with a canonical source and a new private destination. The full capture includes `state`, `workspace` and `workbench-app`. It preserves prior backups, checks all repository data and verifies a fresh restore by exact snapshot ID. A routine legacy backup omits some of these files.

Keep the receipt private. Review outstanding charges, unanswered questions and ambiguous effects. Retain the old instance. Confirm the old writer remains disabled and check the destination with `node src/home/cutover/snapshot.ts verify "$source" "$digest"`. The digest covers relative names, types, modes and contents. Check ownership and account boundaries separately.

## Admission

[The unit](../deploy/home/alfred-home.service) expects a dedicated non-login account, a read-only source, a private writer directory and an administrator-owned profile. Before initialization create the empty writer directory with mode 0700, owned by the service account. Use the paths in the unit. Keep real values outside the repository.

- Set `ALFRED_HOME_SNAPSHOT` to the verified digest and `ALFRED_HOME_MODEL` to the existing OpenAI chat model. Set `ALFRED_HOME_MONTHLY_LIMIT_USD` for every mode. This value can lower the inherited cap. Previous spend counts in the applicable local day and month.
- Set `ALFRED_HOME_PORT` to the tunnel's loopback port. Keep the original `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `ALFRED_WORKBENCH_OWNER_EMAIL` and `CF_ACCESS_SERVICE_CLIENT_ID`. Keep the connector credential in a separate service. The connector must reach this loopback address in the same network namespace. An old connector attached only to its former pod cannot reach it.
- Local TLS stays disabled unless explicitly selected. Supply a private IPv4 address in `ALFRED_HOME_LOCAL_ADDRESS`, a port in `ALFRED_HOME_LOCAL_PORT`, exact comma-separated client addresses in `ALFRED_HOME_LOCAL_PEERS` and systemd credentials named `certificate` and `private-key`. The client stores one origin. Verify local routing and certificate trust for that origin with the tunnel disconnected.

Run `node src/home/cutover/main.ts init` once under the service identity with the same settings and paths as the unit. It refuses an existing database. Initialization copies only existing active app device hashes and identifiers into the private writer directory. Revocations apply there, leaving the source intact. New credentials and roles cannot join the approved set by editing that copy. Save a closed baseline before activation. Verify paired reads, the original cursor, refusal of new work, single writer and clean shutdown in preview. Preview loads no provider credential.

Only with a chat grant, install [the chat drop-in](../deploy/home/chat.conf) and its protected credential. Exercise an interrupted request and a lost usage receipt only against a disposable writer and simulated transport. On the approved instance, test an authorized message, duplicate and conflicting retries, reconnect, spend, restart and a stop with no pending request. Keep live acceptance separate from the isolated rehearsal.

## Recovery

For an existing Home service, stop new admissions and let accepted work settle before closing the writer. Preserve its database, device revocations and engine files together. For a post-write capture, stage the original directories and a closed copy of the writer directory named `home` under a fresh private root. Repeat capture with `--home`.

On an independent restore, verify the archive and ledger before separating `home` from the read-only source. Check that the service identity can traverse the restore parent and read the source while only the writer directory permits state changes. Reopen the existing writer without running `init`. Verify the current app cursor on the private health socket and confirm a paired client resumes without duplicate delivery. The capture's historical event count covers only the original prefix.

Before any new write, withdraw the new service and verify the original snapshot and empty ledger before considering a return. After a write, preserve both states. Put only an independently verified, stopped `core.sqlite` (0400) in each of two separate sealed directories (0500). Use their pinned hashes and the original source digest.

```sh
node src/home/cutover/reconcile.ts "$digest" "$before" "$before_sha" "$after" "$after_sha"
```

The reader compares the same writer's ordered commands, deliveries and charges. Verify new and uncertain effects with their issuing systems. Unconfirmed charges block further spending, including after restart. Preserve subsequent messages, costs and decisions. No check here authorizes switching a writer, replaying an operation or deleting data.
