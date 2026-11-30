# Watchers

A watcher is a rule Alfred's own code polls: an `https` URL, an RFC 6901 pointer into the JSON it returns, a condition on that value, and an interval. It calls no model and costs nothing. Code: `src/watchers/` (the store, the only writer of `workbench/watchers.json`; `fetch.ts`; `check.ts`; `poller.ts`; commands). Shapes and limits are in `src/api/schema.ts` and `fixtures/api/README.md`. The app can list, pause, resume and delete them; it cannot create one. A watcher is created by the owner's tap on a proposal card (see [Proposing](#proposing)), or by the store's `create` in tests and `app-dev --seed-watcher`.

## What a hit is

The poller runs at start and every minute; an active watcher is due when it was never checked or its last check is at least `intervalMinutes` old. Due watchers are checked one at a time, and a tick that finds a check still running does nothing. A watcher of a bot that does not exist is skipped with a log line, not counted as a failure.

- The value's text is a JSON string's own text, or compact JSON for anything else, clipped to 500 characters. That clipped text is what `lastValue` stores and what every comparison uses.
- `changes` hits when there is a `lastValue` and the text differs; the first check only sets the baseline.
- `equals` and `contains` hit when the condition holds for the new text and did not hold for `lastValue`, so a condition that stays true sends one message, not one per poll.
- A hit posts one message into the watcher's bot's chat (Alfred's when it has none) and sets `lastHitAt`. The message is written by code and carries no `runId`: fetched text is not a run's words, and idea generation reads outbound messages only when they have a `runId`, so a fetched value cannot reach it as something Alfred said. An outbound message in the app pushes as any other.
- `taskId` is stored and ignored for now.

## Proposing

Only the agent proposes (`src/agent/watcher-tools.ts`): `watcher_list` lists the run's own watchers (a bot's run sees its bot's, Alfred's sees Alfred's), and `watcher_propose` takes `title`, `url`, `pointer`, `condition` and `intervalMinutes` with the contract's schemas, and no `botId` or `taskId`: the owner of the watcher is the run's bot. A 21st watcher for the same bot (active or paused) is a tool error and asks nothing. The card is the task tools' confirmation (`新监视`, answers 确认 and 不要), written from the arguments: title, URL, pointer, condition in words, interval, a line naming the bot for a bot's watcher, and a fixed line that the URL is fetched once after 确认. Nothing is fetched before the tap: the URL is the agent's, and a bot without a web tool must not get a request to any public host out of a proposal the owner declines. Only a tap on 确认 goes on; a typed answer, 不要 and a cancelled question fetch and create nothing. After the tap the tool fetches the URL once with `fetchJson` (so the address rule below applies) and resolves the pointer; a failed fetch or a missing pointer creates nothing and is a tool error, and the agent's result says how long the value is and whether an `equals` or `contains` condition already holds (the first check will then notify once). Fetched text never reaches the agent: not the current value, and `watcher_list` says only whether a value was recorded, since a watched endpoint may be anyone's and its text would be read as context by a run that may have no web tool of its own. Errors are written by Alfred's code and carry none of the body. The tools are offered on the task tools' terms (an owner to ask, a store, never a task, revision or ideas run) to Alfred's chat always and to a bot's chat when its `tools` name `mcp__alfred__watcher_propose`; a subagent's call is denied. There is no tool that pauses, changes or deletes a watcher: the app does that.

## Events

`watcher.updated` is appended only when `status`, `pausedBy`, `failures`, `lastHitAt` or `lastError` changes, or `lastValue` is set for the first time. A check that only moves `lastCheckedAt` or `lastValue` is written to the file and nothing else: every cold launch replays the event log from event 0, and a watcher polled every five minutes would otherwise add a few hundred events a day for a value that moves without hitting. `watcher.removed` carries `{id, botId?}`.

## The address rule

`fetchJson` goes to `https:` URLs without a user or password, on port 443, and nowhere else. The host must resolve only to public addresses: the request connects through a `lookup` that resolves the host once and refuses unless every address it returns passes `isPublicAddress`, then hands those same addresses to the connection, so a second resolution cannot differ from the check. A literal IP host is checked before the request, since Node does not call `lookup` for one. An IPv4-mapped IPv6 address is judged by its IPv4 address, and the private, loopback, link-local, reserved, documentation, multicast, translation and tunnelling ranges are refused. Redirects are not followed (a 3xx is a failure), the body is at most 1 MB, and the whole request has 20 s. Nothing in `src/` switches the check off.

## Failures

A failed check (refused address, non-2xx, redirect, timeout, body too large or not JSON, pointer not found) adds one to `failures` and records `lastError`. The fifth in a row pauses the watcher with `pausedBy: failures` and posts one message naming the last error. A success resets `failures` to 0 and clears the error. Resuming, by the owner, does the same reset; an owner's pause sets `pausedBy: owner`. A check that comes back after the owner paused or deleted the watcher is dropped.

## Development

`scripts/app-dev.ts` takes two options that `run` has no counterpart of (`scripts/` is not in the image): `--seed-watcher` creates one Alfred watcher (`changes` on `/price`, every 5 minutes) when there is none, and `--watcher-fixture <file>` makes the poller's fetch return that file's JSON for every URL, read afresh at each check, so a local stack can make a watcher hit without the network.
