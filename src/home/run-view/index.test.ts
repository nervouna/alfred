import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { Event, Message, Run } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { EventListener } from "../../events.ts";
import { openRunView } from "./index.ts";

const at = "2026-01-02T00:00:00.000Z";
const id = "k7m2qa";
const running: Run = { id, kind: "task", title: "Test", status: "running", startedAt: at, costUsd: 0, files: [] };
const failed: Run = { ...running, status: "failed", endedAt: at, costUsd: 0.002, error: "Interrupted" };
const start: Event = {
  id: 1, type: "message.created", at,
  data: { id: "in-" + id, at, runId: id, direction: "in", text: running.title, channel: "app", files: [], clientId: "test" },
};

function update(position: number, run: Run): Event {
  return { id: position, type: "run.updated", at, data: run };
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "alfred-run-view-"));
  const workbench = join(root, "workbench");
  const file = join(workbench, "runs.jsonl");
  const listeners = new Set<EventListener>();
  const facts: Event[] = [start, update(2, running)];
  const offsets: number[] = [];
  const events: ApiEvents = {
    lastId: () => facts.length,
    readSince(after, limit) {
      assert.ok(limit && limit <= 1000);
      offsets.push(after);
      return facts.slice(after, after + 1);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const open = () => {
    const view = openRunView(root, events);
    t.after(() => view.close());
    return view;
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, workbench, file, listeners, facts, offsets, events, open, read: () => fs.readFileSync(file, "utf8") };
}

test("bounded replay, duplicate and live notifications never supply a header or a step", async (t) => {
  const f = fixture(t);
  const view = f.open();
  assert.deepEqual(f.offsets, [0, 1, 2]);
  const before = f.read();
  const [notify] = f.listeners;
  assert.ok(notify);
  notify({ type: "message.delta", at, data: { runId: id, streamId: "stream", text: "PRIVATE" } });
  notify(update(2, failed));
  notify(update(2, failed));
  assert.deepEqual(f.offsets, [0, 1, 2]);
  await setImmediate();
  assert.equal(f.read(), before);
  assert.equal(view.error, undefined);

  f.facts.push(update(3, failed));
  notify(start);
  view.close();
  assert.equal(f.listeners.size, 0);
  const final = f.read();
  assert.deepEqual(JSON.parse(final), failed);
  f.facts.length = 0;
  notify(start);
  await setImmediate();
  assert.equal(f.read(), final);
  assert.equal(view.error, undefined);
});

test("one steering message belongs to the current run without replacing its title or start", (t) => {
  const f = fixture(t);
  const card = { id: "write-" + id, runId: id };
  const options = ["Yes", "No"].map(label => ({ label, description: "" }));
  const questions = [{ question: "Write?", header: "Write", options, multiSelect: false }];
  const waiting = { ...running, title: "Waiting for computer" };
  f.facts.push(
    { id: 3, type: "question.asked", at, data: { ...card, questions } },
    { id: 4, type: "question.answered", at, data: { ...card, answers: { "Write?": "Yes" } } },
    update(5, waiting),
  );
  const view = f.open();
  const later = "2026-01-02T00:00:01.000Z";
  const steer: Message = {
    id: "steer-" + id, at: later, runId: id, direction: "in", channel: "app", clientId: "follow", text: "PRIVATE", files: [],
  };
  for (const bad of [
    { ...steer, id: "in-" + id },
    { ...steer, runId: "aa2222" },
    { ...steer, clientId: "test" },
    { ...steer, id: "steer-aa2222" },
  ]) {
    f.facts.push({ id: 6, type: "message.created", at: later, data: bad });
    assert.equal(view.refresh(), false);
    f.facts.pop();
  }
  f.facts.push({ id: 6, type: "message.created", at: later, data: steer });
  assert.ok(view.refresh());
  assert.deepEqual(JSON.parse(f.read()), waiting);
  f.facts.push({ id: 7, type: "message.created", at: later, data: { ...steer, clientId: "again" } });
  assert.equal(view.refresh(), false);
  f.facts.pop();
  const done: Run = { ...running, status: "done", endedAt: later, costUsd: 0.0004, model: "cedar-1" };
  f.facts.push(
    { id: 7, type: "message.created", at: later, data: {
      id: "out-" + id, at: later, runId: id, direction: "out", channel: "app", text: "PRIVATE", files: [],
    } },
    { id: 8, type: "run.updated", at: later, data: done },
  );
  assert.ok(view.refresh());
  assert.deepEqual(JSON.parse(f.read()), done);
});

test("a close during a read cancels reentrant notifications before they can replace the last snapshot", async (t) => {
  const f = fixture(t);
  const view = f.open();
  const [notify] = f.listeners;
  assert.ok(notify);
  const before = f.read();
  f.facts.push(update(3, failed));
  const read = f.events.readSince;
  let once = true;
  f.events.readSince = (after, limit) => {
    if (once) {
      once = false;
      notify(start);
      view.close();
    }
    return read(after, limit);
  };
  assert.equal(view.refresh(), false);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.read(), before);
  const reads = f.offsets.length;
  await setImmediate();
  assert.equal(f.offsets.length, reads);
  assert.equal(f.read(), before);
});

test("gaps, stale or conflicting history and changed identities leave the complete prior snapshot", (t) => {
  const f = fixture(t);
  const view = f.open();
  const before = f.read();
  const invalid: Event[][] = [
    [],
    [start, update(2, { ...running, title: "changed" })],
    [start, update(3, running)],
    [start, update(2, running), update(2, failed)],
    [start, update(2, running), update(3, { ...failed, id: "../bad" })],
    [start, update(2, running), update(3, { ...failed, id: "aa2222" })],
    [start, update(2, running), update(3, { ...failed, costUsd: -1 })],
    [start, update(2, running), update(3, { ...failed, endedAt: undefined })],
    [start, update(2, running), update(3, { ...failed, startedAt: "2025-01-01T00:00:00Z" })],
    [start, update(2, running), update(3, failed), update(4, running)],
  ];
  for (const bad of invalid) {
    f.facts.splice(0, f.facts.length, ...bad);
    assert.equal(view.refresh(), false);
    assert.ok(view.error);
    assert.equal(f.read(), before);
  }
  f.facts.splice(0, f.facts.length, start, update(2, running), update(3, failed));
  const gap = t.mock.method(f.events, "readSince", () => []);
  assert.equal(view.refresh(), false);
  assert.equal(f.read(), before);
  gap.mock.restore();
  const stale = t.mock.method(f.events, "lastId", () => 2);
  assert.equal(view.refresh(), false);
  assert.equal(f.read(), before);
  stale.mock.restore();
  assert.ok(view.refresh());
  assert.equal(view.error, undefined);
  assert.deepEqual(JSON.parse(f.read()), failed);
});

test("an interrupted rename never exposes a partial update and the next notification retries", async (t) => {
  const f = fixture(t);
  const view = f.open();
  const before = f.read();
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("Interrupted"); });
  f.facts.push(update(3, failed));
  const [notify] = f.listeners;
  assert.ok(notify);
  notify(start);
  await setImmediate();
  assert.equal(rename.mock.callCount(), 1);
  assert.ok(view.error);
  assert.equal(f.read(), before);
  assert.deepEqual(fs.readdirSync(f.workbench), ["runs.jsonl"]);
  rename.mock.restore();
  notify(start);
  await setImmediate();
  assert.equal(view.error, undefined);
  assert.deepEqual(JSON.parse(f.read()), failed);
});

test("the destination must be a fresh private scratch path with a single writer", (t) => {
  const f = fixture(t);
  assert.throws(() => openRunView(".", f.events));
  fs.chmodSync(f.root, 0o755);
  assert.throws(f.open);
  fs.chmodSync(f.root, 0o700);
  const other = fixture(t);
  const alias = join(other.root, "alias");
  fs.symlinkSync(f.root, alias);
  assert.throws(() => openRunView(alias, f.events));
  fs.mkdirSync(f.workbench, { mode: 0o700 });
  fs.writeFileSync(f.file, "existing");
  assert.throws(f.open);
  assert.equal(f.read(), "existing");
  fs.unlinkSync(alias);
  const view = other.open();
  assert.throws(other.open);
  assert.equal(fs.statSync(other.workbench).mode & 0o777, 0o700);
  assert.equal(fs.statSync(other.file).mode & 0o777, 0o600);
  view.close();
  assert.throws(other.open);
});

test("corruption, file aliases and directory replacement do not authorize overwriting foreign data", (t) => {
  const f = fixture(t);
  const other = fixture(t);
  const view = f.open();
  const original = f.read();
  f.facts.push(update(3, failed));
  fs.writeFileSync(f.file, "damaged");
  assert.equal(view.refresh(), false);
  assert.equal(f.read(), "damaged");
  fs.writeFileSync(f.file, original);
  const alias = join(other.root, "alias");
  fs.linkSync(f.file, alias);
  assert.equal(view.refresh(), false);
  fs.unlinkSync(alias);
  fs.renameSync(f.file, alias);
  fs.symlinkSync(alias, f.file);
  assert.equal(view.refresh(), false);
  fs.unlinkSync(f.file);
  fs.writeFileSync(f.file, original, { mode: 0o600 });
  assert.equal(view.refresh(), false);
  fs.renameSync(f.workbench, other.workbench);
  fs.symlinkSync(other.workbench, f.workbench);
  assert.equal(view.refresh(), false);
  assert.equal(fs.readFileSync(alias, "utf8"), original);
  assert.equal(other.read(), original);
});
