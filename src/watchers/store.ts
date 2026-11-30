// The owner's watchers, in $STATE_DIR/workbench/watchers.json, which only this store writes. A watcher is a rule Alfred's
// code polls (see docs/watchers.md). A change is written at once; it is appended to the event log as watcher.updated
// with the whole watcher only when something the app shows changed, so a poll that only moves the time of the last
// check, or a value that is not a hit, grows nothing that every cold launch replays. Nothing here fetches anything.

import path from "node:path";

import { DEFAULT_BOT_ID, MAX_WATCHER_ERROR_CHARS, MAX_WATCHER_FAILURES, type Watcher, type WatcherList, WatcherListSchema, WatcherSchema } from "../api/schema.ts";
import { type EventLog, sharedEventLog } from "../events.ts";
import { WORKBENCH_STATE_DIR, newRunId } from "../runs.ts";
import { readJson, writeJson } from "../store.ts";

export const WATCHERS_FILE = path.join(WORKBENCH_STATE_DIR, "watchers.json");

const MINUTE_MS = 60_000;

/** A watcher the schema does not accept. Its message names the first problem. */
export class InvalidWatcher extends Error {}

export interface WatcherStoreOptions {
  /** The watchers file. By default workbench/watchers.json under the state directory. */
  file?: string;
  events?: EventLog;
  now?: () => Date;
}

/** What create() takes: the rule. The store gives the id, the state and the times. */
export interface WatcherInput {
  /** The bot the watcher belongs to; Alfred's have none, and "alfred" is never stored. */
  botId?: string;
  title: string;
  url: string;
  pointer: string;
  condition: Watcher["condition"];
  intervalMinutes: number;
  taskId?: string;
}

/** What one check found: the value's text (already clipped) and whether it is a hit, or why the check failed. */
export type CheckOutcome = { ok: true; value: string; hit: boolean } | { ok: false; error: string };

export class WatcherStore {
  private readonly file: string;
  private readonly events: EventLog;
  private readonly now: () => Date;
  /** Oldest created first. A change replaces a watcher's object, so a watcher returned earlier does not change. */
  private watchers: Watcher[];

  constructor({ file = WATCHERS_FILE, events = sharedEventLog(), now = () => new Date() }: WatcherStoreOptions = {}) {
    this.file = file;
    this.events = events;
    this.now = now;
    this.watchers = loadWatchers(file);
  }

  list(): Watcher[] {
    return [...this.watchers];
  }

  find(id: string): Watcher | undefined {
    return this.watchers.find((watcher) => watcher.id === id);
  }

  /** A new active watcher. Throws InvalidWatcher, and writes nothing, when the result does not fit WatcherSchema. */
  create(input: WatcherInput): Watcher {
    const stamp = this.now().toISOString();
    const id = newRunId((candidate) => this.watchers.some((watcher) => watcher.id === candidate));
    const candidate = {
      id,
      ...(input.botId && input.botId !== DEFAULT_BOT_ID ? { botId: input.botId } : {}),
      title: input.title,
      url: input.url,
      pointer: input.pointer,
      condition: input.condition,
      intervalMinutes: input.intervalMinutes,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      status: "active",
      failures: 0,
      createdAt: stamp,
      updatedAt: stamp,
    };
    const parsed = WatcherSchema.safeParse(candidate);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new InvalidWatcher(`${issue?.path.map(String).join(".") ?? ""} ${issue?.message ?? "is invalid"}`.trim());
    }
    return this.save([...this.watchers, parsed.data], parsed.data, true);
  }

  /**
   * Pauses or resumes the watcher; undefined when there is no such watcher. Pausing sets who paused it (the owner when
   * not said). Resuming clears that, the failures in a row and the last error. A call that changes nothing writes and
   * logs nothing.
   */
  setStatus(id: string, status: Watcher["status"], pausedBy: NonNullable<Watcher["pausedBy"]> = "owner"): Watcher | undefined {
    const current = this.find(id);
    if (!current) return undefined;
    const next: Watcher = { ...current, status };
    if (status === "active") {
      delete next.pausedBy;
      delete next.lastError;
      next.failures = 0;
    } else {
      next.pausedBy = pausedBy;
    }
    if (sameState(current, next)) return current;
    return this.change(current, next);
  }

  /** Deletes the watcher and appends watcher.removed; false when there is no such watcher. */
  remove(id: string): boolean {
    const current = this.find(id);
    if (!current) return false;
    const watchers = this.watchers.filter((watcher) => watcher.id !== id);
    writeJson(this.file, { watchers } satisfies WatcherList);
    this.watchers = watchers;
    this.events.append("watcher.removed", { id, ...(current.botId ? { botId: current.botId } : {}) });
    return true;
  }

  /**
   * Records a check that ran: the time of it, and either the value (a hit moves lastHitAt; the failures in a row go back
   * to 0) or the error (one more failure; the fifth pauses the watcher, by failures). Undefined when there is no such
   * watcher. The returned watcher is as saved.
   */
  recordCheck(id: string, outcome: CheckOutcome): Watcher | undefined {
    const current = this.find(id);
    if (!current) return undefined;
    const stamp = this.now().toISOString();
    let next: Watcher;
    if (outcome.ok) {
      const { lastError: _error, ...rest } = current;
      next = { ...rest, failures: 0, lastValue: outcome.value, lastCheckedAt: stamp, ...(outcome.hit ? { lastHitAt: stamp } : {}) };
    } else {
      const failures = Math.min(current.failures + 1, MAX_WATCHER_FAILURES);
      next = { ...current, failures, lastError: outcome.error.slice(0, MAX_WATCHER_ERROR_CHARS), lastCheckedAt: stamp };
      if (failures >= MAX_WATCHER_FAILURES) next = { ...next, status: "paused", pausedBy: "failures" };
    }
    return this.change(current, next);
  }

  /** The active watchers to check at `now`: never checked, or last checked at least their interval ago. Oldest created first. */
  due(now: Date): Watcher[] {
    return this.watchers.filter((watcher) => {
      if (watcher.status !== "active") return false;
      if (watcher.lastCheckedAt === undefined) return true;
      return now.getTime() - Date.parse(watcher.lastCheckedAt) >= watcher.intervalMinutes * MINUTE_MS;
    });
  }

  /** Writes `next` in place of `current`, and logs it when what the app shows changed. */
  private change(current: Watcher, next: Watcher): Watcher {
    const saved: Watcher = { ...next, updatedAt: this.now().toISOString() };
    return this.save(
      this.watchers.map((watcher) => (watcher.id === saved.id ? saved : watcher)),
      saved,
      shownChanged(current, saved),
    );
  }

  /** Checks the watcher, writes the whole list, then tells the log when `emit`. */
  private save(watchers: Watcher[], watcher: Watcher, emit: boolean): Watcher {
    WatcherSchema.parse(watcher);
    writeJson(this.file, { watchers } satisfies WatcherList);
    this.watchers = watchers;
    if (emit) this.events.append("watcher.updated", watcher);
    return watcher;
  }
}

/** Whether the two states of a watcher agree on what the owner is told about its health (the times and values aside). */
function sameState(a: Watcher, b: Watcher): boolean {
  return a.status === b.status && a.pausedBy === b.pausedBy && a.failures === b.failures && a.lastError === b.lastError;
}

/** Whether a change from `a` to `b` is one the app shows: not just a later check, or a value that moved without a hit. */
function shownChanged(a: Watcher, b: Watcher): boolean {
  return !sameState(a, b) || a.lastHitAt !== b.lastHitAt || (a.lastValue === undefined && b.lastValue !== undefined);
}

/**
 * The watchers in the file, oldest created first. A missing file holds none. A file that is not a watcher list is an
 * error: starting over would lose the watchers.
 */
function loadWatchers(file: string): Watcher[] {
  let raw: unknown;
  try {
    raw = readJson<unknown>(file);
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON: ${err.message}`);
    throw err;
  }
  if (raw === undefined) return [];
  const parsed = WatcherListSchema.safeParse(raw);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new Error(`${file} is not a watcher list: ${issue?.path.map(String).join(".") ?? ""} ${issue?.message ?? ""}`.trim());
  }
  return parsed.data.watchers.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
