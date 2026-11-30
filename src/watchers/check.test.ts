import assert from "node:assert/strict";
import { test } from "node:test";

import type { Watcher } from "../api/schema.ts";
import { checkWatcher, clipText, resolvePointer } from "./check.ts";

function watcher(condition: Watcher["condition"], extra: Partial<Watcher> = {}, pointer = "/v"): Watcher {
  return {
    id: "h9rw2c",
    title: "t",
    url: "https://example.com/x.json",
    pointer,
    condition,
    intervalMinutes: 5,
    status: "active",
    failures: 0,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    ...extra,
  };
}

test("changes: the first check only sets the baseline, then a different value hits and the same one does not", () => {
  const w = watcher({ kind: "changes" });
  assert.deepEqual(checkWatcher(w, { v: 1 }), { ok: true, value: "1", hit: false });
  assert.deepEqual(checkWatcher({ ...w, lastValue: "1" }, { v: 1 }), { ok: true, value: "1", hit: false });
  assert.deepEqual(checkWatcher({ ...w, lastValue: "1" }, { v: 2 }), { ok: true, value: "2", hit: true });
});

test("equals hits once on the transition to true, not while it stays true, and again after it went false and true", () => {
  const w = watcher({ kind: "equals", value: "ok" });
  assert.equal(checkWatcher(w, { v: "ok" }).ok && (checkWatcher(w, { v: "ok" }) as { hit: boolean }).hit, true, "no last value counts as not holding");
  assert.equal((checkWatcher({ ...w, lastValue: "ok" }, { v: "ok" }) as { hit: boolean }).hit, false);
  assert.equal((checkWatcher({ ...w, lastValue: "ok" }, { v: "no" }) as { hit: boolean }).hit, false);
  assert.equal((checkWatcher({ ...w, lastValue: "no" }, { v: "ok" }) as { hit: boolean }).hit, true);
  assert.equal((checkWatcher(w, { v: "no" }) as { hit: boolean }).hit, false);
});

test("contains likewise", () => {
  const w = watcher({ kind: "contains", value: "sale" });
  const hit = (lastValue: string | undefined, v: string) => (checkWatcher({ ...w, ...(lastValue === undefined ? {} : { lastValue }) }, { v }) as { hit: boolean }).hit;
  assert.equal(hit(undefined, "big sale now"), true);
  assert.equal(hit("big sale now", "big sale today"), false);
  assert.equal(hit("big sale today", "nothing"), false);
  assert.equal(hit("nothing", "a sale"), true);
  assert.equal(hit(undefined, "nothing"), false);
});

test("the JSON string \"5\" has the text 5 and matches equals \"5\"", () => {
  assert.deepEqual(checkWatcher(watcher({ kind: "equals", value: "5" }), { v: "5" }), { ok: true, value: "5", hit: true });
});

test("the JSON number 5 has the text 5 and matches equals \"5\"", () => {
  assert.deepEqual(checkWatcher(watcher({ kind: "equals", value: "5" }), { v: 5 }), { ok: true, value: "5", hit: true });
});

test("other values have compact JSON text", () => {
  assert.equal((checkWatcher(watcher({ kind: "changes" }), { v: { a: [1, 2], b: null } }) as { value: string }).value, '{"a":[1,2],"b":null}');
  assert.equal((checkWatcher(watcher({ kind: "changes" }), { v: null }) as { value: string }).value, "null");
  assert.equal((checkWatcher(watcher({ kind: "changes" }, {}, ""), [1, 2]) as { value: string }).value, "[1,2]");
});

test("a missing pointer is a failure", () => {
  assert.deepEqual(checkWatcher(watcher({ kind: "changes" }, {}, "/a/b"), { a: {} }), { ok: false, error: "pointer /a/b not found" });
  assert.deepEqual(checkWatcher(watcher({ kind: "changes" }, {}, "/0"), { a: 1 }), { ok: false, error: "pointer /0 not found" });
  assert.equal(resolvePointer({}, "/__proto__").found, false);
  assert.equal(resolvePointer({ a: [1] }, "/a/1").found, false);
  assert.equal(resolvePointer({ a: [1] }, "/a/01").found, false);
  assert.deepEqual(resolvePointer({ "a/b": { "~": 3 } }, "/a~1b/~0"), { found: true, value: 3 });
});

test("a long value is stored clipped to 500 characters and compared as stored", () => {
  const long = "x".repeat(600);
  const first = checkWatcher(watcher({ kind: "changes" }), { v: long });
  assert.equal(first.ok && first.value.length, 500);
  assert.equal(first.ok && first.hit, false);
  const stored = first.ok ? first.value : "";
  // The same long value again is not a change; only a difference inside the first 500 is.
  assert.equal((checkWatcher(watcher({ kind: "changes" }, { lastValue: stored }), { v: `${long}y` }) as { hit: boolean }).hit, false);
  assert.equal((checkWatcher(watcher({ kind: "changes" }, { lastValue: stored }), { v: `y${long}` }) as { hit: boolean }).hit, true);
  // equals judges the clipped text: a value that would equal the condition only past the clip does not.
  assert.equal((checkWatcher(watcher({ kind: "contains", value: "END" }), { v: `${"x".repeat(498)}END` }) as { hit: boolean }).hit, false);
});

test("clipText never cuts a character in two", () => {
  const clipped = clipText("😀".repeat(300), 500);
  assert.equal(clipped.length, 500);
  assert.equal(clipText("😀😀", 3), "😀");
  assert.equal(clipText("abc", 5), "abc");
});
