import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { request, streamEvents } from "../../api/client.ts";
import type { Event, LiveEvent, Message } from "../../api/schema.ts";
import { startApi } from "../../api/server.ts";
import { EventLog } from "../../events.ts";
import { Journal } from "../journal/index.ts";
import { openHistory } from "./history.ts";

const at = "2026-12-26T11:00:00Z";
const removed = { type: "watcher.removed", at, data: { id: "t4vq8n" } };
const updated = {
  type: "watcher.updated", at,
  data: {
    id: "t4vq8n", title: "Old notice", url: "https://prices.example.com/vps.json", pointer: "/plans/0/price",
    condition: { kind: "changes" }, intervalMinutes: 360, status: "paused", pausedBy: "owner", failures: 0,
    lastValue: "4.5", lastCheckedAt: at, createdAt: at, updatedAt: at,
  },
};

function fixture(name: string): Event {
  const path = new URL("../../../fixtures/api/events/" + name + ".json", import.meta.url);
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

function message(id: string, direction: Message["direction"], fields: Partial<Message> = {}) {
  const data: Message = { id, at, direction, channel: "app", files: [], text: id, ...fields };
  return { type: "message.created", at, id: 1, data } as const;
}

function scratch(t: TestContext) {
  const directory = fs.mkdtempSync(join(tmpdir(), "history-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "events.jsonl");

  function save(bytes: string | Buffer) {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return createHash("sha256").update(bytes).digest("hex");
  }

  function open(events: { type: string; at: string; data: unknown }[]) {
    const lines = events.map((event, index) => JSON.stringify({ ...event, id: index + 1 }) + "\n");
    return openHistory(file, save(lines.join("")));
  }

  return { file, save, open, socket: join(directory, "api"), suffix: new EventLog(join(directory, "new.jsonl")) };
}

test("retired entries reserve their original ids across full pages, live delivery and reconnection", async t => {
  const { open, socket, suffix } = scratch(t);
  const history = open([updated, message("a", "in"), removed, updated, message("b", "out"), removed]);
  const events = history.events(suffix);
  assert.equal(events.lastId(), 6);
  assert.deepEqual(events.readSince(5), []);
  assert.deepEqual(events.readSince(0, 2).map(event => event.id), [2, 5]);
  assert.deepEqual(events.readSince(3, 2).map(event => event.id), [5]);
  const unexpected = async () => assert.fail("history must not invoke the handler");
  const close = await startApi({
    socket, events, pageSize: 2,
    handler: { submit: unexpected, stopRun: unexpected, answerQuestion: unexpected },
  });
  try {
    const signal = AbortSignal.timeout(5000);
    const response = await request(socket, "GET", "/health", undefined, { signal });
    assert.deepEqual(JSON.parse(response.body), { ok: true, lastEventId: 6 });
    const seen: number[] = [];
    for await (const frame of streamEvents(socket, { signal })) {
      assert.equal(frame.type, "message.created");
      assert.equal(JSON.parse(frame.data).id, frame.id);
      seen.push(frame.id);
      if (seen.length === 2) assert.ok(suffix.append("message.created", message("c", "in").data));
      if (seen.length === 3) break;
    }
    assert.deepEqual(seen, [2, 5, 7]);
    assert.ok(suffix.append("message.created", message("d", "out").data));
    assert.deepEqual(events.readSince(2, 2).map(event => event.id), [5, 7]);
    assert.equal(events.lastId(), 8);
    for (const cursor of [5, 6, 7]) {
      const resumed: number[] = [];
      for await (const frame of streamEvents(socket, { signal, lastEventId: cursor })) {
        resumed.push(frame.id);
        if (frame.id === 8) break;
      }
      assert.deepEqual(resumed, [7, 8].filter(id => id > cursor));
    }
  } finally {
    await close();
  }
});

test("only the two exact retired record shapes may leave a gap", t => {
  const { open, save, file, suffix } = scratch(t);
  const active = {
    id: "b3wd6k", botId: "x", title: "Old", url: "https://example.com/", pointer: "", intervalMinutes: 5,
    taskId: "p3r8vx", status: "active", failures: 0, createdAt: at, updatedAt: at,
  };
  const contains = { ...updated, data: { ...active, condition: { kind: "contains", value: "available" } } };
  const equals = { ...updated, data: { ...updated.data, condition: { kind: "equals", value: "available" } } };
  const history = open([contains, equals, { ...removed, data: { ...removed.data, botId: "x" } }]);
  assert.equal(history.lastId, 3);
  assert.deepEqual(history.events(suffix).readSince(0), []);
  assert.throws(() => openHistory(file, save(JSON.stringify({ ...removed, id: 2 }) + "\n")));
  for (const data of [
    { ...updated.data, status: "active" }, { ...active, condition: { kind: "contains" } },
    { ...updated.data, pointer: "/bad~2" }, { ...updated.data, url: "file:///x" },
    { ...updated.data, intervalMinutes: 4 }, { ...updated.data, failures: 6 },
  ]) assert.throws(() => open([{ ...updated, data }]));
  assert.throws(() => open([{ ...removed, data: { id: "bad" } }]));
  assert.throws(() => open([{ ...removed, data: updated.data }]));
  assert.throws(() => open([{ ...removed, type: "watcher.other" }]));
});

test("the old stream joins live app events at every cursor without replaying transient frames", t => {
  const { open, suffix } = scratch(t);
  const before = [
    "message-created-wechat-in-image", "message-created-app-in", "message-created-bot-in", "message-created-app-in-voice",
    "message-created-delivery-document", "run-updated-running", "run-updated-done", "question-asked", "question-answered",
    "task-updated-weekly-paused", "document-updated-delivered", "document-removed", "annotation-updated-resolved",
    "idea-updated-accepted", "settings-updated", "bot-updated", "computer-access-observe", "computer-exec-job-started",
  ].map(fixture);
  const history = open(before);
  const feed = history.events(suffix);
  assert.equal(feed.lastId(), before.length);
  const observed: (Event | LiveEvent)[] = [];
  const stop = feed.subscribe(event => observed.push(event));
  assert.deepEqual(observed, []);
  const next = suffix.append("message.created", message("new", "in").data)!;
  const delta = suffix.publish("message.delta", { runId: "k7m2qa", streamId: "reply", text: "typing" })!;
  stop();
  const reply = suffix.append("message.created", message("reply", "out").data)!;
  const expected = [...before, next, reply].map((event, index) => ({ ...event, id: index + 1 }));
  assert.deepEqual(observed, [expected[before.length], delta]);
  assert.equal(next.id, 1);
  assert.equal(reply.id, 2);
  assert.equal(history.lastId, before.length);
  assert.equal(feed.lastId(), expected.length);
  for (let cursor = 0; cursor <= expected.length + 1; cursor++) {
    for (const limit of [0, 1, 3, 1000]) {
      assert.deepEqual(feed.readSince(cursor, limit), expected.slice(cursor, cursor + limit));
    }
  }
  for (const invalid of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => feed.readSince(invalid));
    assert.throws(() => feed.readSince(0, invalid));
  }
});

test("the selected bytes remain immutable across default pages, caller edits and reopening", t => {
  const { open, file, save, suffix } = scratch(t);
  const events = Array.from({ length: 1001 }, (_, index) => message("m" + index, "in"));
  const history = open(events);
  const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const feed = history.events(suffix);
  const first = feed.readSince(0);
  assert.equal(first.length, 1000);
  assert.equal(feed.readSince(1000)[0]?.id, 1001);
  assert.deepEqual(openHistory(file, hash).events(suffix).readSince(0), first);
  const returned = first[0]!;
  assert.equal(returned.type, "message.created");
  returned.data.files.push({ path: "inbox/caller" });
  returned.data.text = "changed";
  save("");
  assert.throws(() => openHistory(file, hash));
  assert.deepEqual(feed.readSince(0, 1), [events[0]]);
  assert.equal(open([]).events(suffix).lastId(), 0);
});

test("the original command id reserves bot, text, voice and ordered attachments", t => {
  const { open } = scratch(t);
  const files = [{ path: "inbox/one", kind: "image" as const }, { path: "inbox/two" }];
  const command = { type: "message.send", clientId: "a", text: "first" } as const;
  const history = open([
    message("first", "in", { clientId: "a" }),
    message("second", "in", { clientId: "b", files, input: "voice", botId: "guide" }),
    message("third", "in", { clientId: "ambiguous" }),
    message("fourth", "in", { clientId: "ambiguous", botId: "guide" }),
  ]);
  assert.equal(history.received("a"), true);
  assert.equal(history.received("b"), true);
  assert.equal(history.received("new"), false);
  assert.equal(history.lookup(command), "duplicate");
  assert.equal(history.lookup({ ...command, input: "text", botId: "alfred" }), "duplicate");
  assert.equal(history.lookup({ ...command, clientId: "new" }), undefined);
  assert.equal(history.lookup({ ...command, clientId: "ambiguous", text: "third" }), "conflict");
  const dictation = { ...command, clientId: "b", botId: "guide", input: "voice", text: "second", files } as const;
  assert.equal(history.lookup(dictation), "duplicate");
  assert.equal(history.lookup({ ...dictation, files: files.toReversed() }), "conflict");
  assert.equal(history.lookup({ ...dictation, files: [{ path: "inbox/one" }, files[1]!] }), "conflict");
  assert.equal(history.lookup({ ...dictation, text: "second " }), "conflict");
  assert.equal(history.lookup({ ...dictation, input: "text" }), "conflict");
  assert.equal(history.lookup({ ...dictation, botId: "alfred" }), "conflict");
});

test("only prior same-bot text exchanges fit the byte budget, never an unpaired request", t => {
  const { open } = scratch(t);
  const current = { runId: "k7m2qa" };
  const other = { botId: "x", runId: "m8d2qw" };
  const history = open([
    message("old", "in"), message("answer", "out"),
    message("问🫖", "in", current), message("private", "in", other),
    message("答\n", "out", current), message("other", "out", other),
    fixture("run-updated-done"), fixture("run-updated-bot"),
    message("retired", "in", { channel: "wechat" }), message("retired-out", "out", { channel: "wechat" }),
    message("/stop", "in"), message("stopped", "out"),
    message("failed", "in"), message("oops", "out", { error: "lost" }),
    message("waiting", "in"), message("delivery", "out", { taskId: "t5w2hf" }),
    message("unverified", "in", { runId: "t2x3qc" }), message("unfinished", "out", { runId: "t2x3qc" }),
    message("pending", "in"),
  ]);
  const pair = [{ role: "user", text: "问🫖" }, { role: "assistant", text: "答\n" }];
  const bytes = Buffer.byteLength(JSON.stringify(pair));
  const ids = new Set([current.runId, other.runId]);
  assert.deepEqual(history.context("alfred", bytes - 1, ids), []);
  assert.deepEqual(history.context("alfred", bytes, ids), pair);
  assert.deepEqual(history.context("alfred", 1024, ids), pair);
  assert.deepEqual(history.context("alfred", 1024, new Set()), []);
  assert.deepEqual(history.context("x", 1024, ids), [{ role: "user", text: "private" }, { role: "assistant", text: "other" }]);
  assert.deepEqual(history.context("unknown", 1024, ids), []);
  assert.throws(() => history.context("x", -1, ids));
});

test("a session boundary removes earlier messages from model context without removing them from the app", t => {
  const { open } = scratch(t);
  const run = fixture("run-updated-done");
  assert.equal(run.type, "run.updated");
  const first = { runId: "m8d2qw" };
  const current = { runId: run.data.id };
  const history = open([
    message("old", "in", first), message("old answer", "out", first),
    { ...run, data: { ...run.data, id: first.runId } },
    message("/new", "in"), message("queued", "in"), message("queue receipt", "out"),
    message("question", "in", current), message("session notice", "out"),
    message("part one", "out", current), message("part two", "out", current), run,
  ]);
  assert.equal(history.lastId, 11);
  assert.deepEqual(history.context("alfred", 4096, new Set([first.runId, current.runId])), [
    { role: "user", text: "question" }, { role: "assistant", text: "part one\n\npart two" },
  ]);
});

test("legacy command case and whitespace do not carry a retired session into the model", t => {
  const { open, suffix } = scratch(t);
  const run = fixture("run-updated-done");
  assert.equal(run.type, "run.updated");
  const previous = { runId: run.data.id };
  const eligible = new Set([previous.runId]);
  for (const text of ["/NEW", "  /ReSuMe  ", "/new\twith input"]) {
    const events: Event[] = [
      message("before", "in", previous), message("reply", "out", previous), run,
      message("command", "in", { text }),
    ];
    const history = open(events);
    assert.equal(history.lastId, 4);
    assert.deepEqual(history.context("alfred", 4096, eligible), []);
    assert.deepEqual(history.events(suffix).readSince(0), events.map((event, index) => ({ ...event, id: index + 1 })));
  }
});

test("run allocation excludes old run, parent, task, execution and message references", t => {
  const history = scratch(t).open([
    fixture("run-updated-subagent"), fixture("task-updated-weekly-paused"), fixture("computer-exec-job-started"),
    message("out-t2x3qc", "out", { runId: "r2abcy" }),
  ]);
  for (const id of ["h6w4tz", "k7m2qa", "e7v5mk", "k4m9xq", "r2abcy", "t2x3qc"]) assert.ok(history.hasRun(id));
  assert.equal(history.hasRun("m8d2qw"), false);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let first: string | undefined;
  const journal = new Journal(db, id => {
    first ??= id;
    return id === first || history.hasRun(id);
  });
  const command = { type: "message.send", clientId: "new", text: "new" } as const;
  const entry = journal.admit("owner", command);
  assert.equal(entry.status, "accepted");
  assert.ok(first);
  assert.notEqual(entry.receipt.runId, first);
  assert.equal(journal.admit("owner", command).status, "duplicate");
  assert.equal(journal.readAfter("owner", "alfred", 0).length, 1);
});

test("reject changed digests, torn, malformed, ambiguous, unsupported or reordered input without leaking text", t => {
  const { save, file } = scratch(t);
  const event = message("sensitive", "in");
  const line = JSON.stringify(event) + "\n";
  const second = JSON.stringify({ ...event, id: 2 }) + "\n";
  const invalid = [
    line.slice(0, -1), "\n", line + "\n", second, line + line, line + second,
    line.replace('"id":1', '"id":2,"id":1'), line.replace("message.created", "retired"),
    line.replace('"files":[]', '"files":[],"unlisted":true'),
    Buffer.concat([Buffer.from(line), Buffer.from([255, 10])]),
  ];
  for (const value of invalid) {
    const hash = save(value);
    assert.throws(() => openHistory(file, hash), (error: Error) => !error.message.includes("sensitive"));
  }
  const hash = save(line);
  assert.throws(() => openHistory(file, "0".repeat(64)));
  const link = file + ".link";
  fs.symlinkSync(file, link);
  assert.throws(() => openHistory(link, hash));
  fs.chmodSync(file, 0o644);
  assert.throws(() => openHistory(file, hash));
  fs.chmodSync(file, 0o600);
  fs.linkSync(file, file + ".copy");
  assert.throws(() => openHistory(file, hash));
});
