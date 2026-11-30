import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { WatcherSchema } from "../api/schema.ts";
import { EventLog } from "../events.ts";
import { InvalidWatcher, WatcherStore } from "./store.ts";
import type { WatcherInput } from "./store.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-watchers-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let opened = 0;
function open() {
  const dir = path.join(tmp, `s${opened++}`);
  const clock = { now: new Date("2026-11-30T08:00:00Z") };
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const file = path.join(dir, "watchers.json");
  const store = new WatcherStore({ file, events, now: () => clock.now });
  const log = () => events.readSince(0, 1000).map((event) => ({ type: event.type, data: event.data as Record<string, unknown> }));
  const advance = (minutes: number) => (clock.now = new Date(clock.now.getTime() + minutes * 60_000));
  return { dir, file, events, store, clock, log, advance };
}

const input: WatcherInput = {
  title: "价格",
  url: "https://prices.example.com/p.json",
  pointer: "/price",
  condition: { kind: "equals", value: "5" },
  intervalMinutes: 5,
};

test("create gives an active watcher that fits the schema, in the file and the log; list and find see it", () => {
  const s = open();
  const watcher = s.store.create({ ...input, botId: "x" });
  assert.equal(WatcherSchema.safeParse(watcher).success, true);
  assert.match(watcher.id, /^[2-9a-hjkmnp-z]{6}$/);
  assert.equal(watcher.status, "active");
  assert.equal(watcher.failures, 0);
  assert.equal(watcher.botId, "x");
  assert.deepEqual(s.store.list(), [watcher]);
  assert.equal(s.store.find(watcher.id), watcher);
  assert.equal(s.store.find("nothere"), undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, "utf8")), { watchers: [watcher] });
  assert.deepEqual(s.log(), [{ type: "watcher.updated", data: watcher }]);
  assert.equal(s.store.create({ ...input, botId: "alfred" }).botId, undefined, "alfred is never stored");
  assert.deepEqual(new WatcherStore({ file: s.file, events: s.events }).list().map((w) => w.id), s.store.list().map((w) => w.id), "a restart reads it back");
});

test("a create that does not fit the schema throws InvalidWatcher and writes nothing", () => {
  const s = open();
  for (const bad of [{ url: "http://x.example.com/" }, { intervalMinutes: 1 }, { pointer: "price" }, { title: "" }]) {
    assert.throws(() => s.store.create({ ...input, ...bad }), InvalidWatcher);
  }
  assert.equal(fs.existsSync(s.file), false);
  assert.deepEqual(s.log(), []);
  assert.deepEqual(s.store.list(), []);
});

test("a check that only moves lastCheckedAt, or an equals value that moves without a hit, writes the file and no event", () => {
  const s = open();
  const watcher = s.store.create(input);
  s.advance(5);
  s.store.recordCheck(watcher.id, { ok: true, value: "4", hit: false });
  assert.equal(s.log().length, 2, "the first value is shown: created, then lastValue set for the first time");
  for (const value of ["3", "2", "4", "4"]) {
    s.advance(5);
    s.store.recordCheck(watcher.id, { ok: true, value, hit: false });
  }
  assert.equal(s.log().length, 2, "no event for a moving value or a later check");
  const saved = s.store.find(watcher.id);
  assert.equal(saved?.lastValue, "4");
  assert.equal(saved?.lastCheckedAt, s.clock.now.toISOString());
  assert.equal(JSON.parse(fs.readFileSync(s.file, "utf8")).watchers[0].lastCheckedAt, s.clock.now.toISOString(), "but the file has it");
});

test("watcher.updated follows each change of status, pausedBy, failures, lastHitAt, lastError and the first lastValue", () => {
  const s = open();
  const { id } = s.store.create(input);
  const types = () => s.log().length;
  s.advance(5);
  s.store.recordCheck(id, { ok: true, value: "1", hit: false });
  assert.equal(types(), 2, "first lastValue");
  s.store.recordCheck(id, { ok: true, value: "5", hit: true });
  assert.equal(types(), 3, "a hit moves lastHitAt");
  assert.ok(s.store.find(id)?.lastHitAt);
  s.store.recordCheck(id, { ok: false, error: "boom" });
  assert.equal(types(), 4, "a failure");
  assert.equal(s.store.find(id)?.lastError, "boom");
  s.store.recordCheck(id, { ok: false, error: "boom" });
  assert.equal(types(), 5, "failures count up");
  s.store.recordCheck(id, { ok: true, value: "1", hit: false });
  assert.equal(types(), 6, "a success clears the failures and the error");
  assert.equal(s.store.find(id)?.failures, 0);
  assert.equal(s.store.find(id)?.lastError, undefined);
  s.store.setStatus(id, "paused", "owner");
  assert.equal(types(), 7, "pausing");
  assert.equal(s.store.find(id)?.pausedBy, "owner");
  s.store.setStatus(id, "paused", "owner");
  assert.equal(types(), 7, "pausing again changes nothing, and appends nothing");
  s.store.setStatus(id, "active");
  assert.equal(types(), 8, "resuming");
  s.store.setStatus(id, "active");
  assert.equal(types(), 8, "resuming again changes nothing");
  assert.deepEqual(s.log().at(-1)?.data, s.store.find(id), "the event carries the whole watcher");
});

test("the fifth failure in a row pauses by failures, and resuming resets failures, pausedBy and lastError", () => {
  const s = open();
  const { id } = s.store.create(input);
  for (let i = 1; i <= 4; i++) {
    s.store.recordCheck(id, { ok: false, error: `e${i}` });
    assert.equal(s.store.find(id)?.status, "active");
    assert.equal(s.store.find(id)?.failures, i);
  }
  const paused = s.store.recordCheck(id, { ok: false, error: "e5" });
  assert.equal(paused?.status, "paused");
  assert.equal(paused?.pausedBy, "failures");
  assert.equal(paused?.failures, 5);
  assert.equal(paused?.lastError, "e5");
  const resumed = s.store.setStatus(id, "active");
  assert.equal(resumed?.status, "active");
  assert.equal(resumed?.failures, 0);
  assert.equal("pausedBy" in (resumed ?? {}), false);
  assert.equal("lastError" in (resumed ?? {}), false);
  assert.equal(s.store.setStatus("nothere", "paused"), undefined);
  assert.equal(s.store.recordCheck("nothere", { ok: false, error: "x" }), undefined);
});

test("a long error is clipped to 300 characters", () => {
  const s = open();
  const { id } = s.store.create(input);
  assert.equal(s.store.recordCheck(id, { ok: false, error: "x".repeat(500) })?.lastError?.length, 300);
});

test("remove appends watcher.removed, with the botId only when there is one", () => {
  const s = open();
  const alfred = s.store.create(input);
  const bots = s.store.create({ ...input, botId: "x" });
  assert.equal(s.store.remove(alfred.id), true);
  assert.equal(s.store.remove(bots.id), true);
  assert.equal(s.store.remove(bots.id), false);
  const removed = s.log().filter((event) => event.type === "watcher.removed");
  assert.deepEqual(removed.map((event) => event.data), [{ id: alfred.id }, { id: bots.id, botId: "x" }]);
  assert.deepEqual(s.store.list(), []);
});

test("due gives the active watchers never checked or last checked a whole interval ago, oldest created first", () => {
  const s = open();
  const a = s.store.create({ ...input, intervalMinutes: 10 });
  s.advance(1);
  const b = s.store.create({ ...input, intervalMinutes: 5 });
  s.advance(1);
  const c = s.store.create(input);
  assert.deepEqual(s.store.due(s.clock.now).map((w) => w.id), [a.id, b.id, c.id]);
  s.store.recordCheck(a.id, { ok: true, value: "1", hit: false });
  s.store.recordCheck(b.id, { ok: true, value: "1", hit: false });
  s.store.setStatus(c.id, "paused");
  assert.deepEqual(s.store.due(s.clock.now), []);
  s.advance(5);
  assert.deepEqual(s.store.due(s.clock.now).map((w) => w.id), [b.id]);
  s.advance(5);
  assert.deepEqual(s.store.due(s.clock.now).map((w) => w.id), [a.id, b.id]);
});

test("a file that is not a watcher list stops the store from starting", () => {
  const s = open();
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(s.file, JSON.stringify({ watchers: [{ id: "x" }] }));
  assert.throws(() => new WatcherStore({ file: s.file, events: s.events }), /not a watcher list/);
});
