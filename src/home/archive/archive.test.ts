import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import type { BotList, Event, TaskList } from "../../api/schema.ts";
import { ArchiveError, createSnapshot, readArchive, restoreArchive, type ArchiveSource } from "./index.ts";

const log = "events/events.jsonl";
const bots = "workbench/bots.json";
const tasks = "workbench/tasks.json";

function fixture(path: string) {
  return readFileSync(new URL("../../../fixtures/api/" + path + ".json", import.meta.url));
}

function event(name: string): Event {
  return JSON.parse(fixture("events/" + name).toString());
}

function lines(values: unknown[]) {
  return Buffer.from(values.map(value => JSON.stringify(value) + "\n").join(""));
}

function source(events: Event[], snapshotId = "sample"): ArchiveSource {
  return {
    snapshotId,
    highWaterMark: events.length,
    files: {
      [log]: lines(events.map((e, index) => ({ ...e, id: index + 1 }))),
      [bots]: fixture("responses/bot-list"),
      [tasks]: fixture("responses/task-list"),
    },
  };
}

function database(t: TestContext, path = ":memory:") {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  return db;
}

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("all durable event types and original bytes survive paging past 1,000 and reopening", t => {
  const path = join(scratch(t), "archive.sqlite");
  const message = event("message-created-app-in");
  assert.equal(message.type, "message.created");
  const events: Event[] = Array.from({ length: 1001 }, (_, index) => ({
    ...message, data: { ...message.data, id: "m-" + index },
  }));
  events.push(...[
    "message-created-bot-in", "message-created-delivery-document", "message-created-wechat-in-image",
    "message-created-app-in-voice", "run-updated-running", "run-updated-done", "question-asked",
    "question-answered", "computer-access-observe", "computer-exec-job-started", "bot-updated",
    "task-updated-weekly-paused", "document-updated-delivered", "document-removed",
    "annotation-updated-resolved", "settings-updated", "idea-updated-accepted",
  ].map(event));
  const input = source(events);
  const before = structuredClone(input);
  const fetch = t.mock.method(globalThis, "fetch", assert.fail);
  const connect = t.mock.method(Socket.prototype, "connect", assert.fail);
  const snapshot = createSnapshot(input);
  const db = new DatabaseSync(path);
  try {
    assert.equal(restoreArchive(db, snapshot), "imported");
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
      .map(row => row.name), ["archive_files_v1", "archive_snapshots_v1"]);
  } finally {
    db.close();
  }

  assert.deepEqual(structuredClone(input), before);
  assert.deepEqual(createSnapshot(input).manifest, snapshot.manifest);
  input.files[log].fill(0);
  const reopened = database(t, path);
  assert.equal(restoreArchive(reopened, snapshot), "unchanged");
  const view = readArchive(reopened, "sample");
  assert.equal(view.defaultBotId, "alfred");
  const botList: BotList = JSON.parse(fixture("responses/bot-list").toString());
  const taskList: TaskList = JSON.parse(fixture("responses/task-list").toString());
  assert.deepEqual(view.bots, botList.bots);
  assert.deepEqual(view.tasks, taskList.tasks);
  assert.equal(view.timeZone, "Asia/Taipei");
  assert.equal(view.tasks.find(task => task.status === "active")?.nextRunAt, "2026-10-26T07:45:00.000Z");
  assert.equal(view.tasks.find(task => task.status === "paused")?.id, "t5w2hf");
  assert.deepEqual(view.snapshot, snapshot);
  const { manifest } = view.snapshot;
  assert.equal(manifest.version, 1);
  assert.equal(manifest.snapshotId, "sample");
  assert.equal(manifest.highWaterMark, 1018);
  for (const name of [log, bots, tasks] as const) {
    const bytes = before.files[name];
    assert.deepEqual(view.snapshot.files[name], bytes);
    assert.equal(manifest.files[name].length, bytes.byteLength);
    assert.equal(manifest.files[name].sha256, createHash("sha256").update(bytes).digest("hex"));
  }
  assert.equal(manifest.files[log].count, 1018);
  assert.equal(manifest.files[bots].count, 1);
  assert.equal(manifest.files[tasks].count, 4);
  const pages = [...view.history(0, 1000), ...view.history(1000, 1000)];
  assert.deepEqual(pages, events.map((e, index) => ({ ...e, id: index + 1 })));
  assert.deepEqual(view.history(1018, 1), []);
  assert.throws(() => view.history(-1, 10));
  assert.throws(() => view.history(0, 0));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

test("confirmation text, cancellation, unmatched answers, grant changes and run evidence stay historical", t => {
  const db = database(t);
  const ask = event("question-asked");
  const answer = event("question-answered");
  const revoke = event("computer-access-none");
  const done = event("run-updated-done");
  assert.equal(ask.type, "question.asked");
  assert.equal(answer.type, "question.answered");
  assert.equal(revoke.type, "computer.access");
  assert.equal(done.type, "run.updated");
  const answers = Object.fromEntries(ask.data.questions.map(q => [q.question, "确认"]));
  const events: Event[] = [
    event("run-updated-running"), ask,
    { ...answer, data: { ...answer.data, answers } },
    { ...ask, data: { ...ask.data, id: "cancel" } },
    { ...answer, data: { ...answer.data, id: "cancel", cancelled: true, answers: {} } },
    { ...ask, data: { ...ask.data, botId: "x" } },
    { ...answer, data: { ...answer.data, runId: "m8d2qw", botId: "x" } },
    { ...ask, data: { ...ask.data, id: "miss" } },
    { ...answer, data: { ...answer.data, id: "miss", answers: {} } },
    event("computer-access-operate"), { ...revoke, data: { ...revoke.data, botId: "x" } },
    done, { ...done, data: { ...done.data, botId: "x", status: "running", endedAt: undefined } },
    { ...done, data: { ...done.data, id: "k4m9xq", endedAt: undefined } },
  ];
  restoreArchive(db, createSnapshot(source(events)));
  const view = readArchive(db, "sample");
  assert.deepEqual(view.questions.map(q => [q.status, q.events.map(e => e.id)]), [
    ["answered-unverified", [2, 3]], ["cancelled", [4, 5]],
    ["unresolved", [6]], ["unresolved", [7]], ["unresolved", [8, 9]],
  ]);
  assert.deepEqual(view.grants.map(e => [e.id, e.data.botId, e.data.profile]), [[10, "x", "operate"], [11, "x", "none"]]);
  const terminal = view.runs.filter(r => r.status === "terminal");
  assert.deepEqual(terminal.map(r => [r.botId, r.runId]), [["alfred", "k7m2qa"]]);
  assert.ok(view.runs.some(r => r.runId === "k4m9xq" && r.status === "unverified"));
  assert.ok(view.runs.some(r => r.runId === "m8d2qw" && r.status === "unverified"));
});

test("only a single matching later job exit settles a start, even after the parent run ends", t => {
  const db = database(t);
  const start = event("computer-exec-job-started");
  const exit = event("computer-exec-job-ended");
  const done = event("run-updated-bot");
  assert.equal(start.type, "computer.exec");
  assert.equal(exit.type, "computer.exec");
  assert.equal(done.type, "run.updated");
  const changed = (fields: Partial<typeof exit.data>): Event => ({ ...exit, data: { ...exit.data, ...fields } });
  const events: Event[] = [start, { ...done, data: { ...done.data, id: "k4m9xq" } }];
  const uncertain: Event[][] = [
    [], [changed({ jobId: "different" })], [changed({ botId: "alfred" })],
    [changed({ computerId: "another" })], [changed({ runId: "m8d2qw" })],
    [changed({ profile: "operate" })], [changed({ argv: ["different"] })],
    [changed({ tool: "exec" })], [changed({ exitCode: null })], [changed({ signal: "SIGKILL" })],
    [changed({ exitCode: null, error: "lost" })], [changed({ exitCode: null, error: "no-exit" })],
    [changed({ exitCode: null, error: "closed" })], [changed({ exitCode: null, signal: "unclear" })],
    [exit, exit], [start, exit],
  ];
  for (const [index, receipts] of uncertain.entries()) {
    const id = "job-" + index;
    restoreArchive(db, createSnapshot(source([...events, ...receipts], id)));
    const view = readArchive(db, id);
    assert.equal(view.runs.find(r => r.runId === "k4m9xq")?.status, "terminal");
    assert.equal(view.executions[0]?.status, "unverified", id);
  }
  restoreArchive(db, createSnapshot(source([exit, start], "backward")));
  assert.equal(readArchive(db, "backward").executions[0]?.status, "unverified");
  restoreArchive(db, createSnapshot(source([...events, exit, event("computer-exec-operate-timeout")])));
  const view = readArchive(db, "sample");
  assert.deepEqual(view.executions.map(j => [j.status, j.events.map(e => e.id)]), [
    ["exit-recorded", [1, 3]], ["exit-recorded", [4]],
  ]);
});

test("gap accounting includes retired, malformed, torn, repeated and reordered entries", t => {
  const db = database(t);
  const input = source([event("message-created-app-in")]);
  const retired = { id: 10, type: "retired", data: "sensitive" };
  const broken = Buffer.concat([
    lines([event("message-created-app-in"), { ...event("run-updated-running"), id: 4 },
      event("run-updated-running"), { id: 4, type: "message.created" }, retired]),
    Buffer.from("sensitive\n" + '{"id":11,'),
  ]);
  const snapshot = createSnapshot(input);
  const bad = { ...snapshot, files: { ...input.files, [log]: broken },
    manifest: { ...snapshot.manifest, highWaterMark: 12 } };
  assert.throws(() => restoreArchive(db, bad), (err: unknown) => {
    assert.ok(err instanceof ArchiveError);
    assert.equal(err.highWaterMark, 10);
    assert.deepEqual(err.counts, { unsupported: 1, invalid: 2, torn: 1, duplicate: 1, reordered: 1, missing: 8 });
    assert.doesNotMatch(JSON.stringify(err) + err.message, /sensitive/);
    return true;
  });
  const many = Buffer.from("sensitive\n".repeat(100));
  assert.throws(() => createSnapshot({ ...input, files: { ...input.files, [log]: many } }), (err: unknown) => {
    assert.ok(err instanceof ArchiveError);
    assert.equal(err.counts.invalid, 100);
    assert.equal(err.diagnostics.length, 20);
    assert.deepEqual(err.diagnostics[0], { file: log, position: 1, reason: "invalid" });
    return true;
  });
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n, 0);
});

test("no private extensions, ambiguous keys, missing sources or incomplete sequences enter an archive", () => {
  const msg = event("message-created-app-in");
  const input = source([msg]);
  const reordered = { data: msg.data, type: msg.type, at: msg.at, id: msg.id };
  const formatted = { ...input.files, [log]: lines([reordered]), [tasks]: Buffer.from(JSON.stringify(JSON.parse(fixture("responses/task-list").toString()), null, 4)) };
  assert.deepEqual(createSnapshot({ ...input, files: formatted }).files, structuredClone(formatted));
  const botList: BotList = JSON.parse(fixture("responses/bot-list").toString());
  const taskList: TaskList = JSON.parse(fixture("responses/task-list").toString());
  const badFiles = [
    { [log]: lines([{ ...msg, data: { ...msg.data, sessionId: "sensitive" } }]) },
    { [log]: lines([{ ...msg, data: { ...msg.data, files: [{ path: "f", vendor: "sensitive" }] } }]) },
    { [log]: Buffer.from('{"\\u0064ata":{"token":"sensitive"},' + JSON.stringify(msg).slice(1) + "\n") },
    { [log]: Buffer.from('{"id":2,' + JSON.stringify(msg).slice(1) + "\n") },
    { [log]: Buffer.from(JSON.stringify(msg).replace('"id":1,', '"id":1.00000000000000001,') + "\n") },
    { [log]: lines([msg]).subarray(0, -1) },
    { [log]: Buffer.concat([Buffer.of(0xff), lines([msg])]) },
    { [log]: Buffer.alloc(0) },
    { [bots]: Buffer.from('{"bots":[],"devices":["sensitive"]}') },
    { [bots]: lines([{ bots: [...botList.bots, ...botList.bots] }]) },
    { [tasks]: lines([{ ...taskList, tasks: [...taskList.tasks, ...taskList.tasks] }]) },
    { [tasks]: Buffer.from('{"timeZone":"UTC","tasks":[') },
    { [tasks]: Buffer.from('{"tasks":[]}') },
    { ["workbench/runs.jsonl"]: Buffer.from("sensitive") },
  ];
  for (const files of badFiles) {
    assert.throws(() => createSnapshot({ ...input, files: { ...input.files, ...files } }), ArchiveError);
  }
  const missing = { ...input.files };
  Reflect.deleteProperty(missing, tasks);
  assert.throws(() => createSnapshot({ ...input, files: missing }), ArchiveError);
  const extraSource = { ...input, sessionId: "sensitive" };
  assert.throws(() => createSnapshot(extraSource), ArchiveError);
  assert.throws(() => createSnapshot({ ...input, highWaterMark: 2 }), ArchiveError);
  assert.throws(() => createSnapshot({ ...input, highWaterMark: 0 }), ArchiveError);
  assert.equal(createSnapshot(source([])).manifest.highWaterMark, 0);
});

test("conflicts, corrupt snapshots and an interrupted write leave the first publication intact", t => {
  const path = join(scratch(t), "archive.sqlite");
  const writer = database(t, path);
  const other = database(t, path);
  const first = createSnapshot(source([event("message-created-app-in")]));
  assert.equal(restoreArchive(writer, first), "imported");
  assert.equal(restoreArchive(other, first), "unchanged");
  assert.throws(() => restoreArchive(other, createSnapshot(source([event("message-created-bot-in")]))), /conflict/);
  const next = createSnapshot(source([event("message-created-bot-in")], "next"));
  writer.exec("BEGIN");
  assert.throws(() => readArchive(writer, "sample"), ArchiveError);
  writer.exec("ROLLBACK");
  const extraSnapshot = { ...next, privateMetadata: "sensitive" };
  assert.throws(() => restoreArchive(writer, extraSnapshot), ArchiveError);
  const { manifest } = next;
  const changed = { ...manifest.files[log], count: 99 };
  assert.throws(() => restoreArchive(writer, { ...next, manifest: { ...manifest, version: 2 } }));
  assert.throws(() => restoreArchive(writer, { ...next, manifest: { ...manifest, files: { ...manifest.files, [log]: changed } } }));
  const changedFiles = { ...next.files, [bots]: Buffer.from('{"bots":[]}') };
  assert.throws(() => restoreArchive(writer, { ...next, files: changedFiles }));
  let interrupted = false;
  writer.function("interrupt_write", () => {
    interrupted = true;
    assert.throws(() => readArchive(other, "next"));
    return 0;
  });
  writer.exec("CREATE TEMP TRIGGER halt BEFORE INSERT ON archive_files_v1 WHEN NEW.name = 'workbench/tasks.json' BEGIN SELECT interrupt_write(); SELECT RAISE(ABORT, 'interrupted'); END");
  assert.throws(() => restoreArchive(writer, next));
  assert.equal(interrupted, true);
  assert.equal(writer.isTransaction, false);
  writer.exec("DROP TRIGGER halt");
  writer.exec("CREATE TEMP TRIGGER skip BEFORE INSERT ON archive_files_v1 WHEN NEW.name = 'workbench/tasks.json' BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => restoreArchive(writer, next));
  assert.equal(writer.isTransaction, false);
  assert.equal(other.prepare("SELECT count(*) AS n FROM archive_snapshots_v1").get()?.n, 1);
  assert.equal(other.prepare("SELECT count(*) AS n FROM archive_files_v1").get()?.n, 3);
  assert.deepEqual(readArchive(other, "sample").snapshot, first);
  other.prepare("UPDATE archive_files_v1 SET bytes = ? WHERE name = ?").run(changedFiles[bots], bots);
  assert.throws(() => readArchive(writer, "sample"));
  assert.throws(() => restoreArchive(writer, first));
});

function boundaryTest(hook: "connection" | "authorizer") {
  test("publication fails closed if SQLite skips a transaction boundary via " + hook, t => {
    const snapshot = createSnapshot(source([]));
    for (const step of ["BEGIN", "COMMIT"]) {
      const db = database(t);
      let intercepted = false;
      if (hook === "authorizer") {
        db.setAuthorizer((action, operation) => {
          if (action !== constants.SQLITE_TRANSACTION || operation !== step) return constants.SQLITE_OK;
          intercepted = true;
          return constants.SQLITE_IGNORE;
        });
      } else {
        const exec = db.exec.bind(db);
        db.exec = sql => {
          if (sql.startsWith(step)) intercepted = true;
          else exec(sql);
        };
      }
      assert.throws(() => restoreArchive(db, snapshot), ArchiveError);
      assert.equal(intercepted, true);
      assert.equal(db.isTransaction, false);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n, 0);
      assert.throws(() => readArchive(db, "sample"), ArchiveError);
    }
  });
}

boundaryTest("connection");
if (typeof DatabaseSync.prototype.setAuthorizer === "function") boundaryTest("authorizer");

test("an unsupported target or a caller-owned transaction cannot be changed by restore", t => {
  const db = database(t);
  const snapshot = createSnapshot(source([]));
  db.exec("BEGIN");
  assert.throws(() => restoreArchive(db, snapshot), ArchiveError);
  assert.equal(db.isTransaction, true);
  db.exec("ROLLBACK");
  db.exec("CREATE TABLE archive_snapshots_v2 (id TEXT PRIMARY KEY)");
  assert.throws(() => restoreArchive(db, snapshot), ArchiveError);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
    .map(row => row.name), ["archive_snapshots_v2"]);
});

test("fresh process restores exported bytes from only the portable code, schema and zod", t => {
  const root = scratch(t);
  const db = database(t);
  const input = source([event("message-created-bot-in"), event("computer-exec-job-started")]);
  restoreArchive(db, createSnapshot(input));
  const { snapshot } = readArchive(db, "sample");
  for (const path of ["src/api/schema.ts", "src/home/archive", "node_modules/zod"]) {
    cpSync(new URL("../../../" + path, import.meta.url), join(root, path), {
      recursive: true, filter: file => !file.endsWith(".test.ts"),
    });
  }
  const payload = {
    manifest: snapshot.manifest,
    files: Object.fromEntries(Object.entries(snapshot.files).map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")])),
  };
  const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=.", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { readArchive, restoreArchive } from "./src/home/archive/index.ts";
    const { manifest, files } = JSON.parse(readFileSync(0, "utf8"));
    for (const name of Object.keys(files)) files[name] = new Uint8Array(Buffer.from(files[name], "base64"));
    assert.throws(() => import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
    assert.throws(() => import.meta.resolve("@mariozechner/pi-agent-core"));
    assert.throws(() => import.meta.resolve("@earendil-works/pi-ai"));
    assert.throws(() => import.meta.resolve("@earendil-works/pi-durable"));
    const target = new DatabaseSync(":memory:");
    try {
      assert.equal(restoreArchive(target, { manifest, files }), "imported");
      const view = readArchive(target, "sample");
      assert.deepEqual(view.snapshot, { manifest, files });
      assert.deepEqual(view.history(0, 2).map(e => e.id), [1, 2]);
      assert.equal(view.executions[0].status, "unverified");
      assert.equal(view.timeZone, "Asia/Taipei");
    } finally {
      target.close();
    }
  `], { cwd: root, input: JSON.stringify(payload), encoding: "utf8", env: { HOME: root }, timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
});
