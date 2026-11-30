// Polling the watchers: every minute, each active watcher whose interval has passed is fetched, checked and recorded, one
// at a time. A hit and the fifth failure in a row each post one message into the watcher's bot's chat, written here, not
// by an agent: no model is called, and the message carries no run id (fetched text is not what a run said). See
// docs/watchers.md.

import type { BotStore } from "../bots/store.ts";
import { DEFAULT_BOT_ID, MAX_WATCHER_ERROR_CHARS, MAX_WATCHER_FAILURES, type Watcher } from "../api/schema.ts";
import { appOutbound, recorded } from "../channels.ts";
import type { EventLog } from "../events.ts";
import { describeError, log } from "../log.ts";
import { checkWatcher, clipText } from "./check.ts";
import type { WatcherStore } from "./store.ts";

/** The most of the value that a message shows. */
const MESSAGE_VALUE_CHARS = 200;
const TICK_MS = 60_000;

export interface WatchersOptions {
  store: WatcherStore;
  /** The bot store, to look up the bot a watcher belongs to. */
  bots: Pick<BotStore, "get">;
  /** Fetches the URL's JSON, or throws with the reason (see fetchJson). */
  fetch: (url: string) => Promise<unknown>;
  events: EventLog;
  workspace: string;
  now?: () => Date;
  /** The time between checks for due watchers; a minute by default. */
  intervalMs?: number;
}

/** What the owner is told on a hit. */
export function hitMessage(watcher: Watcher, value: string): string {
  const shown = clipText(value, MESSAGE_VALUE_CHARS);
  const head = watcher.condition.kind === "changes" ? `「${watcher.title}」有变化：${shown}` : `「${watcher.title}」命中：${shown}`;
  return `${head}\n${new URL(watcher.url).hostname}`;
}

/** What the owner is told when failures pause a watcher. */
export function pausedMessage(watcher: Watcher): string {
  return `「${watcher.title}」连续 ${MAX_WATCHER_FAILURES} 次检查失败，已暂停：${watcher.lastError ?? ""}`;
}

/** Posts a message into the watcher's bot's chat (Alfred's when it has none). A failure to post is logged. */
async function say(options: WatchersOptions, watcher: Watcher, text: string): Promise<void> {
  const botId = watcher.botId && watcher.botId !== DEFAULT_BOT_ID ? watcher.botId : undefined;
  try {
    await recorded(appOutbound(), options.events, { workspace: options.workspace, botId }).text(text);
  } catch (err) {
    log.error(`watcher ${watcher.id}: could not post its message: ${describeError(err)}`);
  }
}

/**
 * Checks every watcher that is due, one at a time, until `stopped` says to stop. A watcher whose bot does not exist is
 * skipped with one log line, not counted as a failure.
 */
export async function checkDueWatchers(options: WatchersOptions, stopped: () => boolean = () => false): Promise<void> {
  const { store, bots } = options;
  const now = options.now ?? (() => new Date());
  for (const listed of store.due(now())) {
    if (stopped()) return;
    // The batch was listed before the first fetch: one paused or deleted since is not fetched.
    const due = store.find(listed.id);
    if (!due || due.status !== "active") continue;
    if (due.botId && due.botId !== DEFAULT_BOT_ID && !bots.get(due.botId)) {
      log.warn(`watcher ${due.id} belongs to bot ${due.botId}, which does not exist: not checking it`);
      continue;
    }
    let json: unknown;
    let failure: string | undefined;
    try {
      json = await options.fetch(due.url);
    } catch (err) {
      failure = describeError(err);
    }
    // The owner may have paused or deleted it while the fetch ran: then the answer is dropped.
    const current = store.find(due.id);
    if (!current || current.status !== "active") continue;
    // A check that throws (a value too deep to serialise) is this watcher's failure, never the end of the pass.
    let outcome: ReturnType<typeof checkWatcher>;
    try {
      outcome = failure === undefined ? checkWatcher(current, json) : { ok: false, error: failure };
    } catch (err) {
      outcome = { ok: false, error: describeError(err).slice(0, MAX_WATCHER_ERROR_CHARS) };
    }
    const saved = store.recordCheck(current.id, outcome);
    if (!saved) continue;
    if (outcome.ok && outcome.hit) await say(options, saved, hitMessage(saved, outcome.value));
    else if (!outcome.ok && saved.status === "paused") await say(options, saved, pausedMessage(saved));
  }
}

/**
 * Checks at start and then every `intervalMs`. A tick that finds a check still running does nothing. The returned
 * function stops the timer and waits for the check in progress; it checks no further watcher.
 */
export function startWatchers(options: WatchersOptions): () => Promise<void> {
  let running: Promise<void> | undefined;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    running = checkDueWatchers(options, () => stopped)
      .catch((err: unknown) => log.error(`watchers: ${describeError(err)}`))
      .finally(() => {
        running = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, options.intervalMs ?? TICK_MS);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
