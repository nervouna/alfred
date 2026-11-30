// Polling the watchers: every minute, each active watcher whose interval has passed is fetched, checked and recorded, one
// at a time. A hit and the fifth failure in a row each post one message into the watcher's bot's chat, written here, not
// by an agent: no model is called, and the message carries no run id (fetched text is not what a run said). See
// docs/watchers.md.

import type { BotStore } from "../bots/store.ts";
import { DEFAULT_BOT_ID, MAX_TASK_RUN_PAYLOAD_CHARS, MAX_WATCHER_ERROR_CHARS, MAX_WATCHER_FAILURES, type Task, type Watcher } from "../api/schema.ts";
import { appOutbound, recorded } from "../channels.ts";
import type { EventLog } from "../events.ts";
import { describeError, log } from "../log.ts";
import { checkWatcher, clipText, describeCondition } from "./check.ts";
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
  /** The task store, to look up the task a watcher names. Without `tasks` and `wake` a watcher's `taskId` is ignored. */
  tasks?: { get(id: string): Task | undefined };
  /** Queues a run of the task with the hit as its payload; false when none was queued. */
  wake?: (taskId: string, payload: string) => boolean;
  /** Whether the task has a run queued or running (the handler's taskBusy): a busy task is not woken. */
  busy?: (taskId: string) => boolean;
}

/** What became of the task a hit named: woken, or not, and why. */
type Wake = { title: string; woken: true } | { title: string; woken: false; reason: "已暂停" | "已完成" | "已在运行" | "不存在" };

/** The owner of a watcher or a task: its bot's id, none for Alfred's. */
const ownerOf = (botId: string | undefined) => (botId === DEFAULT_BOT_ID ? undefined : botId);

/** What the owner is told on a hit. */
export function hitMessage(watcher: Watcher, value: string, wake?: Wake): string {
  const shown = clipText(value, MESSAGE_VALUE_CHARS);
  const head = watcher.condition.kind === "changes" ? `「${watcher.title}」有变化：${shown}` : `「${watcher.title}」命中：${shown}`;
  const task = wake && (wake.woken ? `已运行任务「${wake.title}」` : `任务「${wake.title}」未运行：${wake.reason}`);
  return [head, ...(task ? [task] : []), new URL(watcher.url).hostname].join("\n");
}

/** What a run woken by a hit is given: the watcher's rule and the value, written by code, at most MAX_TASK_RUN_PAYLOAD_CHARS. */
export function hitPayload(watcher: Watcher, value: string): string {
  const lines = [
    `Watcher: ${watcher.title}`,
    `URL: ${watcher.url}`,
    `Pointer: ${watcher.pointer === "" ? "(the whole document)" : watcher.pointer}`,
    `Condition: ${describeCondition(watcher.condition)}`,
    `Value: ${value}`,
  ];
  return clipText(lines.join("\n"), MAX_TASK_RUN_PAYLOAD_CHARS);
}

/**
 * Wakes the task the watcher names, if it may be: it exists, is the watcher's owner's, is active, and has no run queued or
 * running. Without the task store and `wake` nothing is said about the task. A task that is another owner's is `不存在`,
 * shown by its id, so a message never names another bot's task.
 */
function wakeTask(options: WatchersOptions, watcher: Watcher, value: string): Wake | undefined {
  const { taskId } = watcher;
  if (!taskId || !options.tasks || !options.wake) return undefined;
  const task = options.tasks.get(taskId);
  if (!task || ownerOf(task.botId) !== ownerOf(watcher.botId)) return { title: taskId, woken: false, reason: "不存在" };
  if (task.status !== "active") return { title: task.title, woken: false, reason: task.status === "paused" ? "已暂停" : "已完成" };
  if (options.busy?.(taskId)) return { title: task.title, woken: false, reason: "已在运行" };
  // A refusal here (the handler is closing) leaves nothing queued.
  if (!options.wake(taskId, hitPayload(watcher, value))) return { title: task.title, woken: false, reason: "已在运行" };
  return { title: task.title, woken: true };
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
    if (outcome.ok && outcome.hit) await say(options, saved, hitMessage(saved, outcome.value, wakeTask(options, saved, outcome.value)));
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
