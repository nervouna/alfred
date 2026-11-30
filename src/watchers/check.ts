// One check of a watcher, with no I/O: the value its pointer names in the JSON that was fetched, that value as text, and
// whether it is a hit (see docs/watchers.md). The store and the poller do the rest.

import { MAX_WATCHER_LAST_VALUE_CHARS, type Watcher } from "../api/schema.ts";

/** The condition in words. */
export function describeCondition(condition: Watcher["condition"]): string {
  if (condition.kind === "changes") return "有变化";
  return condition.kind === "equals" ? `等于「${condition.value}」` : `包含「${condition.value}」`;
}

export type CheckResult = { ok: true; value: string; hit: boolean } | { ok: false; error: string };

/** At most `max` UTF-16 units of the text, never cutting a character in two. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const char of text) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

/** The value an RFC 6901 pointer names, or undefined in `found` when the path does not exist. */
export function resolvePointer(json: unknown, pointer: string): { found: true; value: unknown } | { found: false } {
  if (pointer === "") return { found: true, value: json };
  let current = json;
  for (const raw of pointer.split("/").slice(1)) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(token) || Number(token) >= current.length) return { found: false };
      current = current[Number(token)];
    } else if (typeof current === "object" && current !== null) {
      if (!Object.hasOwn(current, token)) return { found: false };
      current = (current as Record<string, unknown>)[token];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

/** A JSON string's own text; anything else, compact JSON. */
export function valueText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function holds(condition: Exclude<Watcher["condition"], { kind: "changes" }>, text: string): boolean {
  return condition.kind === "equals" ? text === condition.value : text.includes(condition.value);
}

/**
 * Checks the fetched JSON against the watcher. The value is stored and compared clipped to what lastValue holds. A
 * `changes` watcher hits when it has a last value and the text differs (the first check only sets the baseline); the
 * others hit when the condition holds now and did not hold for the last value, so one that stays true sends one message.
 */
export function checkWatcher(watcher: Watcher, json: unknown): CheckResult {
  const found = resolvePointer(json, watcher.pointer);
  if (!found.found) return { ok: false, error: `pointer ${watcher.pointer} not found` };
  const value = clipText(valueText(found.value), MAX_WATCHER_LAST_VALUE_CHARS);
  const last = watcher.lastValue;
  const { condition } = watcher;
  const hit =
    condition.kind === "changes"
      ? last !== undefined && value !== last
      : holds(condition, value) && !(last !== undefined && holds(condition, last));
  return { ok: true, value, hit };
}
