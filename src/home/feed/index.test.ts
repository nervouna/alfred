import assert from "node:assert/strict";
import fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { EventSchema, type Event } from "../../api/schema.ts";
import { EventLog, type EventListener } from "../../events.ts";
import { Deliveries } from "../gateway/events.ts";
import type { TurnHome } from "../turn/index.ts";
import { AppFeed } from "./index.ts";

const binding = { owner: "owner-1", home: "journal-1", store: "updates-1" };

function event(name: string, id: number) {
  const path = new URL("../../../fixtures/api/events/" + name + ".json", import.meta.url);
  return EventSchema.parse({ ...JSON.parse(readFileSync(path, "utf8")), id });
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "feed-"));
  const database = join(directory, "feed.sqlite");
  const file = join(directory, "updates.jsonl");
  const feeds: AppFeed[] = [];
  t.after(() => {
    for (const feed of feeds) feed.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const errors: Error[] = [];
  const history: Event[] = [];
  const home = new Deliveries({ events: () => [], subscribe: () => () => {} } as unknown as TurnHome, () => false);
  const store = new EventLog(file);
  const listeners = new Set<EventListener>();
  const subscriptions = t.mock.method(store, "subscribe");
  t.mock.method(home, "subscribe", (listener: EventListener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  t.mock.method(home, "lastId", () => history.length);
  t.mock.method(home, "readSince", (after: number, limit: number) => history.slice(after, after + limit));
  function change() {
    const saved = store.append("document.removed", { id: "r4f7ma" });
    assert.ok(saved);
    return saved;
  }
  function commit(...names: string[]) {
    for (const name of names) history.push(event(name, history.length + 1));
  }
  function notify(input: Parameters<EventListener>[0]) {
    for (const listener of listeners) listener(input);
  }
  function write(events: Event[]) {
    writeFileSync(file, events.map(item => JSON.stringify(item) + "\n").join(""), { mode: 0o600 });
  }
  function edit(sql: string) {
    const db = new DatabaseSync(database);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }
  const options = { home, store, database, binding, onError: (error: Error) => { errors.push(error); } };
  function open(mode: "create" | "resume" = "create") {
    const feed = new AppFeed({ ...options, mode });
    feeds.push(feed);
    return feed;
  }
  return { options, database, file, home, store, listeners, subscriptions, history, errors, open, commit, change, notify, edit, write };
}

test("a reentrant store change follows the whole committed batch, even for a delayed listener", (t) => {
  const f = fixture(t);
  const feed = f.open();
  const first: number[] = [];
  const second: Event[] = [];
  let nested: Event[] = [];
  let latest = 0;
  feed.subscribe(() => { throw new Error("Listener failed"); });
  feed.subscribe(item => {
    if (!("id" in item)) return;
    first.push(item.id);
    if (item.id === 1) {
      item.at = "changed";
      if (item.type === "message.created") item.data.files.length = 0;
      f.change();
      latest = feed.lastId();
      nested = feed.readSince(1);
    }
  });
  feed.subscribe(item => {
    if ("id" in item) second.push(item);
  });
  f.commit("message-created-app-out", "run-updated-done");
  f.notify(f.history[1]!);
  f.notify(f.history[0]!);
  f.notify(f.history[1]!);
  const expected = [...f.history, { ...f.store.readSince(0)[0], id: 3 }];
  assert.deepEqual(first, [1, 2, 3]);
  assert.equal(latest, 3);
  assert.deepEqual(nested, expected.slice(1));
  assert.deepEqual(second, expected);
  assert.equal(f.errors.length, 1);
  const page = feed.readSince(0, 1);
  page[0]!.at = "changed";
  assert.deepEqual(feed.readSince(0), expected);
  assert.deepEqual(feed.readSince(Number.MAX_SAFE_INTEGER), []);
  assert.throws(() => feed.readSince(-1), RangeError);
  assert.throws(() => feed.readSince(0, Number.MAX_SAFE_INTEGER + 1), RangeError);
  feed.close();
  feed.close();
  assert.equal(f.listeners.size, 0);
  assert.throws(() => feed.lastId());
  assert.throws(() => feed.subscribe(() => {}));
  f.change();
  assert.deepEqual(first, [1, 2, 3]);
  const next = f.open("resume");
  assert.deepEqual(next.readSince(0), [...expected, { ...f.store.readSince(1)[0], id: 4 }]);
  assert.equal(f.errors.length, 1);
});

test("a listener can stop delivery after commit and the same cursor survives a missed home tail", (t) => {
  const f = fixture(t);
  const feed = f.open();
  const seen: Event[] = [];
  feed.subscribe(item => {
    if ("id" in item) seen.push(item);
    feed.close();
  });
  const original = f.change();
  assert.deepEqual(seen, [original]);
  f.commit("question-asked", "question-answered");
  const next = f.open("resume");
  assert.deepEqual(next.readSince(0, 1), [original]);
  assert.deepEqual(next.readSince(1), f.history.map(item => ({ ...item, id: item.id + 1 })));
  assert.deepEqual(f.errors, []);
});

test("a failure between indexing and notification preserves the order before a different tail", (t) => {
  const f = fixture(t);
  const read = f.store.readSince.bind(f.store);
  let reads = 0;
  t.mock.method(f.store, "readSince", (after: number, limit: number) => {
    if (++reads === 2) throw new Error("Interrupted before notification");
    return read(after, limit);
  });
  const feed = f.open();
  const seen: unknown[] = [];
  feed.subscribe(item => seen.push(item));
  const change = f.change();
  assert.deepEqual(seen, []);
  assert.equal(f.errors.length, 1);
  assert.equal(f.listeners.size, 0);
  assert.throws(() => feed.lastId());
  f.commit("question-asked");
  assert.deepEqual(f.open("resume").readSince(0), [change, { ...f.history[0], id: 2 }]);
});

test("a source callback delayed past a read and close cannot change a later subscription", (t) => {
  const f = fixture(t);
  const old = f.open();
  const notice = [...f.listeners][0]!;
  f.commit("question-asked");
  assert.deepEqual(old.readSince(0), f.history);
  old.close();
  const next = f.open("resume");
  const seen: unknown[] = [];
  next.subscribe(item => seen.push(item));
  notice(event("message-created-app-out", 1));
  f.notify(f.history[0]!);
  const update = f.change();
  assert.deepEqual(seen, [{ ...update, id: 2 }]);
  assert.deepEqual(f.errors, []);
});

test("the store allowlist preserves public data and ignores timestamps for ordering, with bounded source pages", (t) => {
  const f = fixture(t);
  const types = [
    "task-updated-daily", "document-updated-delivered", "document-removed", "annotation-updated-submitted",
    "idea-updated-accepted", "bot-updated", "settings-updated-speech-voice",
  ];
  const publicEvents = Array.from({ length: 140 }, (_, i) => event(types[i % types.length]!, i + 1));
  f.write(publicEvents);
  const read = t.mock.method(f.store, "readSince");
  const feed = f.open();
  f.commit("question-asked");
  assert.equal(feed.lastId(), 141);
  assert.deepEqual(feed.readSince(0, Number.MAX_SAFE_INTEGER), [...publicEvents, { ...f.history[0], id: 141 }]);
  assert.ok(read.mock.calls.every(call => call.arguments[1]! <= 65));
  feed.close();
  assert.equal(lstatSync(f.database).mode & 0o777, 0o600);
  assert.ok(!readFileSync(f.database).includes("Chinese (Mandarin)"));
  assert.deepEqual(f.open("resume").readSince(139), [publicEvents[139], { ...f.history[0], id: 141 }]);
});

test("each observation scans the real store a constant number of times across many source pages", (t) => {
  const f = fixture(t);
  const example = event("document-removed", 1);
  const history = Array.from({ length: 1024 }, (_, i) => ({ ...example, id: i + 1 }));
  f.write(history);
  const snapshot = f.store.contiguousSnapshot.bind(f.store);
  const limits: number[] = [];
  t.mock.method(f.store, "contiguousSnapshot", () => {
    const view = snapshot();
    return {
      lastId: view.lastId,
      readSince(after: number, limit: number) {
        limits.push(limit);
        return view.readSince(after, limit);
      },
    };
  });
  const read = t.mock.method(fs, "readFileSync");
  const counts: Record<string, number> = {};
  function measure<T>(label: string, observe: () => T) {
    read.mock.resetCalls();
    const result = observe();
    counts[label] = read.mock.calls.filter(call => call.arguments[0] === f.file).length;
    return result;
  }
  const feed = measure("create", () => f.open());
  const live: unknown[] = [];
  feed.subscribe(item => live.push(item));
  const update = measure("append", () => f.change());
  f.commit("question-asked");
  measure("home", () => f.notify(f.history[0]!));
  const question = { ...f.history[0], id: 1026 };
  assert.deepEqual(live, [update, question]);
  const all = [...history, update, question];
  assert.deepEqual(measure("replay", () => feed.readSince(0, all.length)), all);
  assert.deepEqual(measure("tail", () => feed.readSince(1024, 2)), [update, question]);
  feed.close();
  const resumed = measure("resume", () => f.open("resume"));
  assert.deepEqual(resumed.readSince(1024, 2), [update, question]);
  assert.deepEqual(f.errors, []);
  assert.ok(limits.length > 16 && limits.every(limit => limit > 0 && limit <= 65));
  t.diagnostic(JSON.stringify(counts));
  for (const [label, count] of Object.entries(counts)) {
    assert.ok(count >= 1 && count <= 4, label + " scanned the store " + count + " times");
  }
});

test("a reentrant append during a missed store tail follows every page of that tail", (t) => {
  const f = fixture(t);
  const feed = f.open();
  const example = event("document-removed", 1);
  const history = Array.from({ length: 1024 }, (_, i) => ({ ...example, id: i + 1 }));
  f.write(history);
  const seen: Event[] = [];
  let appended: Event | undefined;
  feed.subscribe(item => {
    if (!("id" in item)) return;
    seen.push(item);
    if (item.id === 1) appended = f.change();
  });
  const read = t.mock.method(fs, "readFileSync");
  assert.equal(feed.lastId(), 1025);
  assert.ok(appended);
  assert.deepEqual(seen, [...history, appended]);
  assert.deepEqual(f.errors, []);
  const scans = read.mock.calls.filter(call => call.arguments[0] === f.file).length;
  assert.ok(scans <= 7, "two observations scanned the store " + scans + " times");
  assert.deepEqual(feed.readSince(0, 1025), seen);
});

test("a same-length edit in an earlier store page cannot be reused on the next observation", (t) => {
  const f = fixture(t);
  const example = event("document-removed", 1);
  const history = Array.from({ length: 160 }, (_, i) => ({ ...example, id: i + 1 }));
  f.write(history);
  const feed = f.open();
  assert.deepEqual(feed.readSince(0, history.length), history);
  const size = lstatSync(f.file).size;
  history[77] = { ...example, id: 78, at: "2000-01-01T00:00:00.000Z" };
  f.write(history);
  assert.equal(lstatSync(f.file).size, size);
  const seen: unknown[] = [];
  feed.subscribe(item => seen.push(item));
  f.commit("question-asked");
  f.notify(f.history[0]!);
  assert.deepEqual(seen, []);
  assert.equal(f.errors.length, 1);
  assert.throws(() => feed.lastId());
  assert.throws(() => f.open("resume"));
});

test("a duplicate or changed notification cannot introduce uncommitted text", (t) => {
  const f = fixture(t);
  const feed = f.open();
  const seen: unknown[] = [];
  feed.subscribe(item => seen.push(item));
  f.commit("run-updated-running");
  f.notify(f.history[0]!);
  f.notify(f.history[0]!);
  f.notify(event("message-created-app-out", 1));
  assert.deepEqual(seen, f.history);
  assert.equal(f.errors.length, 1);
  assert.equal(f.listeners.size, 0);
  assert.throws(() => feed.readSince(0));
  assert.deepEqual(f.open("resume").readSince(0), f.history);
});

test("only provisional home text for the current run is live and it cannot enter replay", (t) => {
  const f = fixture(t);
  f.commit("run-updated-running");
  const feed = f.open();
  const seen: unknown[] = [];
  const record: EventListener = item => seen.push(item);
  feed.subscribe(record);
  const data = { runId: "k7m2qa", streamId: "reply-k7m2qa", text: "Draft" };
  const live = { at: f.history[0]!.at, type: "message.delta", data } as const;
  f.notify(live);
  assert.deepEqual(seen, [live]);
  assert.equal(feed.lastId(), 1);
  assert.deepEqual(feed.readSince(0), f.history);
  f.commit("run-updated-done");
  f.notify(f.history[1]!);
  f.notify(live);
  assert.deepEqual(seen, [live, f.history[1]]);
  assert.equal(f.errors.length, 1);
  const next = f.open("resume");
  next.subscribe(record);
  f.store.publish("message.delta", data);
  assert.deepEqual(seen, [live, f.history[1]]);
  assert.equal(f.errors.length, 2);
  assert.deepEqual(f.open("resume").readSince(0), f.history);
});

test("the two sources are not interchangeable and a store cannot deliver chat or computer traffic", (t) => {
  const f = fixture(t);
  const feed = f.open();
  feed.close();
  for (const name of ["message-created-app-in", "run-updated-running", "question-asked", "computer-exec-write", "computer-access-operate"]) {
    f.write([event(name, 1)]);
    assert.throws(() => f.open("resume"));
    assert.equal(f.listeners.size, 0);
  }
  f.write([]);
  f.commit("settings-updated");
  assert.throws(() => f.open("resume"));
  assert.throws(() => new AppFeed({ ...f.options, mode: "resume", home: f.store as unknown as Deliveries }));
});

test("a private index has one writer, an explicit lifetime and a fixed source binding", (t) => {
  const f = fixture(t);
  assert.throws(() => f.open("resume"));
  const feed = f.open();
  assert.throws(() => f.open("create"));
  assert.throws(() => f.open("resume"));
  f.change();
  feed.close();
  for (const key of ["owner", "home", "store"]) {
    const changed = { ...binding, [key]: "other" };
    assert.throws(() => new AppFeed({ ...f.options, binding: changed, mode: "resume" }));
  }
  assert.equal(f.open("resume").lastId(), 1);
});

test("the private index refuses wider permissions without modifying existing state", (t) => {
  const f = fixture(t);
  f.open().close();
  chmodSync(f.database, 0o644);
  const original = readFileSync(f.database);
  assert.throws(() => f.open("resume"));
  assert.deepEqual(readFileSync(f.database), original);
  assert.equal(lstatSync(f.database).mode & 0o777, 0o644);
});

test("neither creating nor resuming through an ancestor alias opens a database", (t) => {
  const f = fixture(t);
  const directory = dirname(f.database);
  const alias = join(directory, "alias");
  symlinkSync(directory, alias);
  const child = mkdtempSync(join(directory, "child-"));
  const real = join(child, "feed.sqlite");
  const database = alias + real.slice(directory.length);
  assert.throws(() => new AppFeed({ ...f.options, database, mode: "create" }));
  assert.equal(existsSync(real), false);
  const feed = new AppFeed({ ...f.options, database: real, mode: "create" });
  feed.close();
  assert.throws(() => new AppFeed({ ...f.options, database, mode: "resume" }));
});

test("a running feed cannot acknowledge a replacement index or recreate one on resume", (t) => {
  const f = fixture(t);
  const feed = f.open();
  const first = f.change();
  renameSync(f.database, f.database + ".original");
  writeFileSync(f.database, "", { mode: 0o600 });
  assert.throws(() => feed.lastId());
  assert.equal(f.listeners.size, 0);
  assert.throws(() => f.open("resume"));
  assert.equal(lstatSync(f.database).size, 0);
  renameSync(f.database + ".original", f.database);
  assert.deepEqual(f.open("resume").readSince(0), [first]);
});

for (const source of ["home", "store"] as const) {
  test("a changed " + source + " prefix stops a later append before it is indexed", (t) => {
    const f = fixture(t);
    const feed = f.open();
    const first = f.change();
    f.commit("question-asked");
    f.notify(f.history[0]!);
    assert.equal(feed.lastId(), 2);
    const seen: unknown[] = [];
    feed.subscribe(item => seen.push(item));
    if (source === "home") {
      f.history[0] = event("question-answered", 1);
      f.change();
    } else {
      f.write([{ ...first, at: "2000-01-01T00:00:00.000Z" }]);
      f.commit("question-answered");
      f.notify(f.history[1]!);
    }
    assert.deepEqual(seen, []);
    assert.equal(f.errors.length, 1);
    assert.equal(f.listeners.size, 0);
    assert.throws(() => feed.lastId());
    assert.throws(() => f.open("resume"));
    const db = new DatabaseSync(f.database, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT length FROM feed_state").get()?.length, 2);
    } finally {
      db.close();
    }
  });
}

for (const mode of ["create", "resume"] as const) {
  test("two unmapped histories have no recoverable order on " + mode, (t) => {
    const f = fixture(t);
    if (mode === "resume") {
      const feed = f.open();
      f.change();
      feed.close();
    }
    f.commit("question-asked");
    f.change();
    assert.throws(() => f.open(mode), /ambiguous/i);
    assert.equal(f.listeners.size, 0);
  });
}

test("changed content, missing evidence and a source gap fail before a cursor can be reused", (t) => {
  const f = fixture(t);
  f.commit("question-asked");
  const feed = f.open();
  const original = f.change();
  feed.close();
  f.write([]);
  assert.throws(() => f.open("resume"));
  f.write([{ ...original, at: "2000-01-01T00:00:00.000Z" }]);
  assert.throws(() => f.open("resume"));
  f.write([original, { ...original, id: 3 }]);
  assert.throws(() => f.open("resume"));
  f.write([original]);
  f.history[0] = event("question-answered", 1);
  assert.throws(() => f.open("resume"));
  f.history[0] = event("question-asked", 1);
  const resumed = f.open("resume");
  f.history[0]!.at = "2000-01-01T00:00:00.000Z";
  assert.throws(() => resumed.readSince(0));
  assert.equal(f.listeners.size, 0);
});

for (const sql of [
  "PRAGMA user_version=2",
  "CREATE TABLE future (id INTEGER)",
  "DELETE FROM feed_state",
  "DELETE FROM feed_events WHERE id=2",
  "DELETE FROM feed_events WHERE id=1",
  "UPDATE feed_events SET fingerprint='changed' WHERE id=1",
  "UPDATE feed_events SET position=3 WHERE id=1",
  "UPDATE feed_events SET id=4 WHERE id=1",
]) {
  test("reopen refuses a damaged index: " + sql, (t) => {
    const f = fixture(t);
    const feed = f.open();
    f.change();
    f.commit("question-asked");
    assert.equal(feed.lastId(), 2);
    feed.close();
    f.edit(sql);
    const before = readFileSync(f.database);
    assert.throws(() => f.open("resume"));
    assert.deepEqual(readFileSync(f.database), before);
    assert.equal(f.listeners.size, 0);
  });
}

test("a failed second subscription detaches the first and releases the writer", (t) => {
  const f = fixture(t);
  f.subscriptions.mock.mockImplementationOnce(() => { throw new Error("Unavailable"); });
  assert.throws(() => f.open());
  assert.equal(f.listeners.size, 0);
  assert.equal(f.open("resume").lastId(), 0);
});
