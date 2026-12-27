import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import type { Event } from "../../api/schema.ts";
import { EventLog } from "../../events.ts";
import { TaskStore } from "../../tasks/store.ts";
import { notificationFor } from "../../workbench/push.ts";
import { Budget } from "../budget/index.ts";
import { Deliveries } from "../gateway/events.ts";
import { Initiative, type Occurrence, type Receipt } from "../initiative/index.ts";
import { ModelPolicy, type ModelRequest } from "../models/index.ts";
import type { TurnHome } from "../turn/index.ts";
import { AppFeed } from "./index.ts";

const identity = { owner: "owner", bot: "iris" };
const destination = { provider: "synthetic", model: "haiku" };
const binding = { ...identity, home: "chat", store: "changes", initiative: "occurrences" };
const message = { result: { kind: "message", text: "A route opened." }, micros: 20 };
const quiet = { result: { kind: "quiet", note: "No changes." }, micros: 10 };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "results-"));
  const clock = { at: Date.parse("2026-01-01T00:00:00Z") };
  const now = () => new Date(clock.at);
  const store = new EventLog(join(directory, "tasks.jsonl"));
  const tasks = new TaskStore({ file: join(directory, "tasks.json"), events: store, now });
  const grants = new Map<string, Occurrence>();
  const calls: string[] = [];
  const adapter = {
    ...destination, boundMicros: 40,
    answer: async (): Promise<Receipt> => message,
    invoke(_request: ModelRequest, attempt: string) {
      calls.push(attempt);
      return adapter.answer();
    },
  };
  const db = new DatabaseSync(join(directory, "initiative.sqlite"));
  const budget = new Budget(db, {
    now, limits: () => ({ timeZone: "UTC", dayMicros: 10_000, monthMicros: 10_000 }),
  });
  const models = new ModelPolicy(db, () => clock.at);
  const select = { principal: identity.owner, bot: identity.bot, conversation: "initiative", role: "primary", turn: "seed" } as const;
  const card = models.propose(select, { ...destination, disclose: ["project"] }, clock.at + 100);
  assert.ok(models.ownerDecision(card, "accept"));
  const options = { ...identity, db, budget, models, tasks, taskEvents: store, adapter, now, grant: (id: string) => grants.get(id) };
  const initiative = new Initiative(options);
  const home = new Deliveries({ events: () => [], subscribe: () => () => {} } as unknown as TurnHome, () => false);
  const errors: Error[] = [];
  const database = join(directory, "feed.sqlite");
  const sources = { database, home, store, binding, initiative, onError: (error: Error) => { errors.push(error); } };
  const feeds: AppFeed[] = [];
  t.after(() => {
    for (const feed of feeds) feed.close();
    initiative.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function open(mode: "create" | "resume" = "create") {
    const feed = new AppFeed({ ...sources, mode });
    feeds.push(feed);
    return feed;
  }

  function due() {
    const at = new Date(clock.at + 1000).toISOString();
    tasks.create({ title: "Route", botId: identity.bot, brief: "Inspect.", schedule: { kind: "once", at } }, "manual");
    clock.at = Date.parse(at);
    const due = tasks.takeDue();
    assert.equal(due.length, 1);
    const { task, scheduledAt } = due[0]!;
    const grant: Occurrence = {
      ...identity, ...destination, actor: "main", source: "task", grantId: "PRIVATE-" + task.id, id: task.id,
      instruction: task.brief, maxMicros: 40, taskEventId: store.lastId(),
      scheduledAt: scheduledAt.getTime(), expiresAt: clock.at + 100_000,
    };
    grants.set(grant.grantId, grant);
    return initiative.queue(grant);
  }

  function wake(id: string) {
    const grant: Occurrence = {
      ...identity, ...destination, actor: "main", source: "wake", grantId: "PRIVATE-" + id, id,
      instruction: "Inspect.", maxMicros: 40, scheduledAt: clock.at, expiresAt: clock.at + 100_000,
    };
    grants.set(grant.grantId, grant);
    return initiative.queue(grant);
  }

  return { db, options, sources, open, due, wake, initiative, adapter, budget, calls, errors, store };
}

test("a task run and reply commit together before a reentrant store update, even with a one-event page", async (t) => {
  const f = fixture(t);
  const feed = f.open();
  const id = f.due();
  const seen: Event[] = [];
  const boundaries: number[] = [];
  feed.subscribe(event => {
    if (!("id" in event)) return;
    seen.push(event);
    if (event.type === "run.updated") {
      boundaries.push(feed.lastId());
      f.store.append("document.removed", { id: "r4f7ma" });
    }
  });
  assert.equal(await f.initiative.run(id), "message");
  const results = f.initiative.events();
  assert.deepEqual(results.map(event => event.type), ["run.updated", "message.created"]);
  assert.deepEqual(boundaries, [4]);
  const pair = results.map(event => ({ ...event, id: event.id + 2 }));
  assert.deepEqual(seen, [...pair, { ...f.store.readSince(2)[0], id: 5 }]);
  assert.deepEqual(feed.readSince(2, 1), [pair[0]]);
  feed.close();
  const resumed = f.open("resume");
  assert.deepEqual(resumed.readSince(3), seen.slice(1));
  assert.equal(resumed.readSince(0).filter(event => notificationFor(event)).length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.budget.report(identity.owner, id).runMicros, 20n);
  assert.deepEqual(f.errors, []);
});

test("finish order wins over task order and a listener can close between a run and its reply", async (t) => {
  const f = fixture(t);
  const feed = f.open();
  const first = f.due();
  const second = f.due();
  const held = Promise.withResolvers<Receipt>();
  f.adapter.answer = () => held.promise;
  const pending = f.initiative.run(first);
  assert.equal(f.calls.length, 1);
  assert.equal(feed.lastId(), 4);
  f.adapter.answer = async () => quiet;
  assert.equal(await f.initiative.run(second), "quiet");
  assert.equal(feed.lastId(), 5);
  const seen: Event[] = [];
  feed.subscribe(event => {
    if ("id" in event) seen.push(event);
    feed.close();
  });
  held.resolve(message);
  assert.equal(await pending, "message");
  const results = f.initiative.events().map(event => ({ ...event, id: event.id + 4 }));
  assert.deepEqual(results.map(event => [event.type, "id" in event.data && event.data.id]), [
    ["run.updated", second], ["run.updated", first], ["message.created", "out-" + first],
  ]);
  assert.deepEqual(seen, [results[1]]);
  const changed = f.store.append("document.removed", { id: "r4f7ma" });
  const next = f.open("resume");
  assert.deepEqual(next.readSince(4), [...results, { ...changed, id: 8 }]);
  assert.deepEqual(next.readSince(6, 1), [results[2]]);
  assert.equal(await f.initiative.run(first), "message");
  assert.equal(next.lastId(), 8);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.errors, []);
});

test("a fresh binding requires the right owner, bot, generation and task log, even with no results", t => {
  const f = fixture(t);
  const mode = "create";
  for (const changed of [
    { owner: "phone" }, { bot: "other" }, { bot: undefined }, { initiative: undefined },
    { initiative: " " }, { initiative: binding.home }, { initiative: binding.store },
  ]) {
    assert.throws(() => new AppFeed({ ...f.sources, mode, binding: { ...binding, ...changed } }));
  }
  assert.throws(() => new AppFeed({ ...f.sources, mode, initiative: undefined }));
  assert.throws(() => new AppFeed({ ...f.sources, mode, initiative: Object.create(Initiative.prototype) }));
  assert.throws(() => new AppFeed({ ...f.sources, mode, store: new EventLog(f.sources.database + ".jsonl") }));
  const feed = f.open();
  assert.throws(() => f.open("resume"));
  feed.close();
  const { owner, home, store } = binding;
  const legacy = { ...f.sources, binding: { owner, home, store }, initiative: undefined };
  assert.throws(() => new AppFeed({ ...legacy, mode: "resume" }));
  assert.throws(() => new AppFeed({ ...f.sources, mode: "resume", binding: { ...binding, initiative: "other" } }));
  const replacement = new DatabaseSync(":memory:");
  const other = new Initiative({ ...f.options, db: replacement });
  try {
    assert.throws(() => new AppFeed({ ...f.sources, mode: "resume", initiative: other }));
  } finally {
    other.close();
    replacement.close();
  }
  assert.equal(f.open("resume").lastId(), 0);
  const database = f.sources.database + ".old";
  new AppFeed({ ...legacy, database, mode: "create" }).close();
  assert.throws(() => new AppFeed({ ...f.sources, database, mode: "resume" }));
  new AppFeed({ ...legacy, database, mode: "resume" }).close();
});

test("a single missed result is recoverable but two offline tails have no shared order", async t => {
  const f = fixture(t);
  f.open().close();
  const checkpoint = "PRIVATE-checkpoint";
  f.adapter.answer = async () => ({ result: { kind: "checkpoint", text: checkpoint }, micros: 12 });
  assert.equal(await f.initiative.run(f.wake("checkpoint")), "checkpoint");
  const resumed = f.open("resume");
  const history = resumed.readSince(0);
  assert.deepEqual(history, f.initiative.events());
  assert.deepEqual(history.map(event => event.type), ["run.updated"]);
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE/);
  assert.equal(history.filter(event => notificationFor(event)).length, 0);
  resumed.close();
  f.adapter.answer = async () => message;
  assert.equal(await f.initiative.run(f.due()), "message");
  assert.throws(() => f.open("resume"), /ambiguous/i);
});

test("observer failure and reentrant subscription cannot reverse a commit or starve another feed", async t => {
  const f = fixture(t);
  const reader = Initiative.deliveries(f.initiative, identity.owner, identity.bot, f.store);
  const calls: string[] = [];
  const snapshots: number[] = [];
  const failing = reader.subscribe(() => {
    calls.push("failed");
    throw new Error("Observer failed");
  });
  let added: (() => void) | undefined;
  const close = reader.subscribe(() => {
    calls.push("closed");
    close();
    snapshots.push(reader.snapshot().length);
    added = reader.subscribe(() => { calls.push("new"); });
  });
  t.after(() => {
    failing();
    close();
    added?.();
  });
  const feed = f.open();
  const seen: Event[] = [];
  feed.subscribe(event => {
    if ("id" in event) seen.push(event);
  });
  const first = f.wake("first");
  assert.equal(await f.initiative.run(first), "message");
  assert.deepEqual(calls, ["failed", "closed"]);
  assert.deepEqual(snapshots, [2]);
  assert.deepEqual(seen, f.initiative.events());
  assert.equal(await f.initiative.run(first), "message");
  f.adapter.answer = async () => quiet;
  assert.equal(await f.initiative.run(f.wake("second")), "quiet");
  assert.deepEqual(calls, ["failed", "closed", "new"]);
  assert.deepEqual(seen, f.initiative.events());
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.errors, []);
});

test("a checkpoint that has a cursor cannot grow a reply after another source advanced", async t => {
  const f = fixture(t);
  const feed = f.open();
  f.adapter.answer = async () => ({ result: { kind: "checkpoint", text: "Draft" }, micros: 20 });
  const id = f.wake("checkpoint");
  assert.equal(await f.initiative.run(id), "checkpoint");
  f.store.append("document.removed", { id: "r4f7ma" });
  assert.equal(feed.lastId(), 2);
  const { run } = f.initiative.inspect(id).outcome!;
  const message = {
    id: "out-" + id, botId: run.botId, channel: "app", direction: "out", text: "Changed", files: [], at: run.endedAt, runId: id,
  };
  f.db.prepare("UPDATE initiative SET status = 'message', outcome = ? WHERE runId = ?").run(JSON.stringify({ run, message }), id);
  assert.throws(() => feed.readSince(2));
  assert.throws(() => f.open("resume"));
});

test("a store cannot copy a genuine initiative reply into the app stream", async t => {
  const f = fixture(t);
  const feed = f.open();
  const seen: Event[] = [];
  feed.subscribe(event => {
    if ("id" in event) seen.push(event);
  });
  assert.equal(await f.initiative.run(f.wake("original")), "message");
  const reply = seen[1];
  assert.ok(reply?.type === "message.created");
  assert.ok(f.store.append("message.created", reply.data));
  assert.deepEqual(seen, f.initiative.events());
  assert.equal(f.errors.length, 1);
  assert.throws(() => feed.lastId());
  assert.throws(() => f.open("resume"));
});

test("a held view cannot read an uncommitted or replaced result", async t => {
  const f = fixture(t);
  assert.equal(await f.initiative.run(f.wake("saved")), "message");
  const reader = Initiative.deliveries(f.initiative, identity.owner, identity.bot, f.store);
  const view = reader.snapshot();
  f.db.exec("BEGIN IMMEDIATE");
  try {
    f.db.exec("UPDATE initiative SET outcome = json_set(outcome, '$.message.text', 'PRIVATE-uncommitted')");
    assert.throws(() => view.readSince(0, 2));
  } finally {
    f.db.exec("ROLLBACK");
  }
  assert.deepEqual(reader.snapshot().readSince(0, 2), f.initiative.events());
  f.db.exec("UPDATE initiative SET outcome = json_set(outcome, '$.message.text', 'Changed')");
  assert.throws(() => view.readSince(0, 2));
});

test("the main result includes a specialist's cost without its private report or assignment", async t => {
  const f = fixture(t);
  const specialist = { provider: "local", model: "sonnet" };
  const at = f.options.now().getTime();
  const grant: Occurrence = {
    ...identity, ...destination, actor: "main", source: "wake", id: "assisted", grantId: "PRIVATE-parent",
    instruction: "Inspect.", scheduledAt: at, expiresAt: at + 100, maxMicros: 50,
    helper: {
      ...specialist, principal: identity.owner, bot: identity.bot, role: "specialist", parentGrantId: "PRIVATE-parent",
      expiresAt: at + 90, brief: "PRIVATE-brief", facts: [],
    },
  };
  const invoke = t.mock.fn(async () => ({ result: { kind: "report", text: "PRIVATE-report" }, micros: 8 }));
  const initiative = new Initiative({
    ...f.options, grant: id => id === grant.grantId ? grant : undefined,
    helper: { ...specialist, capabilities: ["text"], boundMicros: 10, invoke },
  });
  const feed = new AppFeed({ ...f.sources, initiative, mode: "create" });
  try {
    const id = initiative.queue(grant);
    const assignment = { principal: identity.owner, bot: identity.bot, conversation: "initiative", role: "specialist", turn: id } as const;
    const { models } = f.options;
    const card = models.propose(assignment, { ...specialist, disclose: ["project"] }, at + 90);
    assert.ok(models.ownerDecision(card, "accept"));
    assert.equal(await initiative.run(id), "message");
    const events = feed.readSince(0);
    assert.deepEqual(events, initiative.events());
    assert.ok(events[0]?.type === "run.updated" && events[0].data.costUsd === 0.000028);
    assert.equal(events.filter(event => notificationFor(event)).length, 1);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE-/);
    assert.equal(invoke.mock.callCount(), 1);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.errors, []);
  } finally {
    feed.close();
    initiative.close();
  }
});

test("credential-like output never reaches listeners, including quiet notes", async t => {
  for (const result of [{ kind: "message", text: "Bearer PRIVATE-test" }, { kind: "quiet", note: "token=PRIVATE-test" }]) {
    const f = fixture(t);
    const feed = f.open();
    const received = t.mock.fn();
    feed.subscribe(received);
    f.adapter.answer = async () => ({ result, micros: 5 });
    assert.equal(await f.initiative.run(f.wake("private")), result.kind);
    assert.equal(received.mock.callCount(), 0);
    assert.equal(f.errors.length, 1);
    assert.throws(() => feed.lastId());
    assert.throws(() => f.open("resume"));
  }
});

for (const collision of ["run", "message"]) {
  test("the home cannot reuse a committed initiative " + collision + " id", async t => {
    const f = fixture(t);
    const feed = f.open();
    const id = f.wake("collision");
    assert.equal(await f.initiative.run(id), "message");
    const [run, reply] = f.initiative.events();
    assert.ok(run?.type === "run.updated" && reply?.type === "message.created");
    const duplicate = collision === "run" ? run : { ...reply, id: 1, data: { ...reply.data, runId: undefined } };
    t.mock.method(f.sources.home, "lastId", () => 1);
    t.mock.method(f.sources.home, "readSince", () => [duplicate]);
    assert.throws(() => feed.lastId());
    assert.throws(() => f.open("resume"));
  });
}

test("a duplicate home run blocks the entire later initiative pair and releases its observers", async t => {
  const f = fixture(t);
  const id = f.wake("collision");
  const run = {
    id, title: "Chat", status: "running", startedAt: f.options.now().toISOString(), costUsd: 0, kind: "task", files: [],
  };
  t.mock.method(f.sources.home, "lastId", () => 1);
  t.mock.method(f.sources.home, "readSince", () => [{ type: "run.updated", id: 1, at: run.startedAt, data: run }]);
  const deliveries = Initiative.deliveries;
  const detached = t.mock.fn();
  t.mock.method(Initiative, "deliveries", (...args: Parameters<typeof deliveries>) => {
    const reader = deliveries(...args);
    return {
      ...reader,
      subscribe(listener: () => void) {
        const detach = reader.subscribe(listener);
        return () => { detach(); detached(); };
      },
    };
  });
  const feed = f.open();
  const received = t.mock.fn();
  feed.subscribe(received);
  assert.equal(await f.initiative.run(id), "message");
  assert.equal(received.mock.callCount(), 0);
  assert.equal(detached.mock.callCount(), 1);
  assert.equal(f.errors.length, 1);
  assert.throws(() => feed.lastId());
  const db = new DatabaseSync(f.sources.database, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT length FROM feed_state").get()?.length, 1);
  } finally {
    db.close();
  }
});

for (const change of [
  "status = 'stopped'", "outcome = NULL", "sequence = NULL",
  "outcome = json_remove(outcome, '$.message')",
  "outcome = json_set(outcome, '$.message.runId', 'ab2345')",
  "outcome = json_set(outcome, '$.message.botId', 'other')",
  "outcome = json_set(outcome, '$.message.direction', 'in')",
  "outcome = json_set(outcome, '$.message.id', 'duplicate')",
  "outcome = json_set(outcome, '$.run.quietNote', 'Silent')",
  "outcome = json_set(outcome, '$.run.costUsd', 0)",
  "occurrence = json_set(occurrence, '$.actor', 'helper')",
  "occurrence = json_set(occurrence, '$.owner', 'other')",
]) {
  test("an invalid missed result cannot enter a cursor with " + change, async t => {
    const f = fixture(t);
    f.open().close();
    assert.equal(await f.initiative.run(f.wake("bad")), "message");
    f.db.exec("UPDATE initiative SET " + change);
    assert.throws(() => f.open("resume"));
  });
}

test("uncommitted, altered, incomplete and missing evidence stop reads", async t => {
  const f = fixture(t);
  const feed = f.open();
  const id = f.wake("record");
  assert.equal(await f.initiative.run(id), "message");
  f.db.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => feed.readSince(0), /uncommitted/i);
  } finally {
    f.db.exec("ROLLBACK");
  }
  const next = f.open("resume");
  f.db.exec("UPDATE initiative SET sequence = sequence + 1");
  assert.throws(() => next.lastId());
  f.db.exec("UPDATE initiative SET sequence = sequence - 1");
  const original = f.open("resume");
  f.db.exec("UPDATE initiative SET outcome = json_set(outcome, '$.message.text', 'Changed')");
  assert.throws(() => original.readSince(0, 1));
  f.db.prepare("UPDATE initiative SET outcome = json_set(outcome, '$.message.text', ?)").run(message.result.text);
  f.open("resume").close();
  const db = new DatabaseSync(f.sources.database);
  try {
    db.exec("DELETE FROM feed_events WHERE id = 2; UPDATE feed_state SET length = 1");
  } finally {
    db.close();
  }
  assert.throws(() => f.open("resume"));
  f.db.exec("DELETE FROM initiative");
  assert.throws(() => f.open("resume"));
});

test("a long offline initiative history uses one sequence scan across bounded pages", async t => {
  const f = fixture(t);
  for (let i = 0; i < 70; i++) {
    f.adapter.answer = async () => i === 0 ? quiet : message;
    await f.initiative.run(f.wake("event-" + i));
  }
  const expected = f.initiative.events();
  assert.equal(expected.length, 139);
  const full = t.mock.method(f.initiative, "events");
  const deliveries = Initiative.deliveries;
  const limits: number[] = [];
  const views = new Set<unknown>();
  t.mock.method(Initiative, "deliveries", (...args: Parameters<typeof deliveries>) => {
    const reader = deliveries(...args);
    return {
      ...reader,
      snapshot() {
        const view = reader.snapshot();
        if (!views.has(view)) {
          views.add(view);
          const read = view.readSince;
          t.mock.method(view, "readSince", (after: number, limit: number) => {
            limits.push(limit);
            return read(after, limit);
          });
        }
        return view;
      },
    };
  });
  const feed = f.open();
  assert.deepEqual(feed.readSince(0), expected);
  for (const event of expected) assert.deepEqual(feed.readSince(event.id - 1, 1), [event]);
  assert.equal(views.size, 1);
  assert.ok(limits.length > expected.length && limits.every(limit => limit > 0 && limit <= 65));
  assert.equal(full.mock.callCount(), 0);
  assert.equal(f.calls.length, 70);
  assert.deepEqual(f.errors, []);
});
