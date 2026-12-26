import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { RunStopSchema } from "../../api/schema.ts";
import { Journal } from "./index.ts";

const message = { type: "message.send", clientId: "c-1", text: "hello" } as const;
const writer = new URL("./fixtures/writer.ts", import.meta.url);

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-"));
  const file = path.join(dir, "core.sqlite");
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) {
      if (db.isOpen) db.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function open() {
    const db = new DatabaseSync(file);
    connections.push(db);
    return db;
  }
  return { file, open };
}

async function race(file: string, actions: string[], runId?: string) {
  const workers = actions.map((action) => new Worker(writer, { workerData: { file, action, runId } }));
  try {
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const replies = workers.map((worker) => once(worker, "message"));
    for (const worker of workers) worker.postMessage("go");
    return (await Promise.all(replies)).map(([result]) => result);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

function admit(journal: Journal) {
  const first = journal.admit("owner", message);
  assert.equal(first.status, "accepted");
  return first.receipt.runId;
}

test("a lost acknowledgement on the local path recovers one receipt on the remote path after restart", (t) => {
  const { open } = fixture(t);
  const local = open();
  const files = [{ path: "inbox/a", kind: "image" as const }, { path: "inbox/b" }];
  const first = new Journal(local).admit("owner", { ...message, files });
  assert.equal(first.status, "accepted");
  const { runId } = first.receipt;
  RunStopSchema.parse({ type: "run.stop", runId });
  local.close();

  const remote = new Journal(open());
  const retry = {
    ...message,
    files: [{ kind: "image" as const, path: "inbox/a" }, { path: "inbox/b" }],
    input: "text" as const,
    botId: "alfred",
  };
  assert.deepEqual(remote.admit("owner", retry), { status: "duplicate", receipt: first.receipt });
  for (const change of [
    { text: "hello " },
    { botId: "other" },
    { input: "voice" as const },
    { files: files.toReversed() },
    { files: [{ path: "inbox/a" }, { path: "inbox/b" }] },
    { files: [{ path: "inbox/c" }] },
    { files: undefined },
  ]) {
    assert.deepEqual(remote.admit("owner", { ...retry, ...change }), { status: "conflict" });
  }
  const run = remote.get("owner", "alfred", runId);
  assert.deepEqual(run?.intent, retry);
  assert.equal(run?.state, "accepted");
  assert.deepEqual(run?.receipt, first.receipt);
  assert.equal(remote.get("other", "alfred", runId), undefined);
  assert.equal(remote.get("owner", "other", runId), undefined);
  assert.equal(remote.claim("other", runId).status, "missing");
  const other = remote.admit("other", { ...message, text: "another" });
  assert.equal(other.status, "accepted");
  assert.notEqual(other.receipt.runId, runId);
  const bot = remote.admit("owner", { ...message, clientId: "c-2", botId: "other", text: "", files, input: "voice" });
  assert.equal(bot.status, "accepted");
  assert.deepEqual(remote.readAfter("owner", "alfred", 0).map((e) => e.runId), [runId]);
  assert.deepEqual(remote.readAfter("owner", "other", 0).map((e) => e.runId), [bot.receipt.runId]);
  assert.deepEqual(remote.readAfter("other", "alfred", 0).map((e) => e.runId), [other.receipt.runId]);
});

test("independent writers admit and claim once, then race stop against completion", async (t) => {
  const { file, open } = fixture(t);
  const admissions = await race(file, ["admit", "admit"]);
  assert.deepEqual(admissions.map((a) => a.status).sort(), ["accepted", "duplicate"]);
  assert.deepEqual(admissions[0].receipt, admissions[1].receipt);
  const { runId } = admissions[0].receipt;
  const claims = await race(file, ["claim", "claim"], runId);
  assert.deepEqual(claims.map((a) => a.status).sort(), ["applied", "duplicate"]);
  assert.deepEqual(claims[0].event, claims[1].event);

  const db = open();
  const reopened = new Journal(db);
  assert.equal(reopened.get("owner", "alfred", runId)?.state, "running");
  assert.equal(reopened.claim("owner", runId).status, "duplicate");
  db.close();

  const results = await race(file, ["stop", "settle"], runId);
  assert.deepEqual(results.map((r) => r.status).sort(), ["applied", "conflict"]);
  const winner = results.find((r) => r.status === "applied").event;
  const final = new Journal(open());
  const events = final.readAfter("owner", "alfred", 0);
  assert.deepEqual(events.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(events.map((e) => e.kind), ["accepted", "claimed", winner.kind]);
  assert.deepEqual(events[2], winner);
  assert.equal(final.get("owner", "alfred", runId)?.state, winner.kind);
  assert.equal(final.admit("owner", message).status, "duplicate");
  assert.equal(final.readAfter("owner", "alfred", 3).length, 0);
});

test("a reconnect sees each committed step and pending decision once, never a live fragment", (t) => {
  const { open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  assert.equal(journal.settle("owner", runId, "done", "early").status, "conflict");
  assert.equal(journal.claim("owner", runId).status, "applied");
  const step = journal.append("owner", runId, "step-1", "prepared");
  assert.equal(step.status, "applied");
  assert.throws(() => journal.append("owner", runId, "step-2", JSON.parse('{"kind":"message.delta","text":"partial"}')));
  const page = journal.readAfter("owner", "alfred", 0, 3);
  assert.deepEqual(page.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(page[2], step.event);
  assert.equal(journal.wait("owner", runId, "card-1", "Proceed?").status, "applied");
  db.close();

  const next = new Journal(open());
  assert.deepEqual(next.append("owner", runId, "step-1", "prepared"), { status: "duplicate", event: step.event });
  assert.equal(next.append("owner", runId, "step-1", "changed").status, "conflict");
  assert.equal(next.append("owner", runId, "step-2", "too early").status, "conflict");
  assert.equal(next.wait("owner", runId, "card-1", "Proceed?").status, "duplicate");
  assert.equal(next.wait("owner", runId, "card-1", "Changed?").status, "conflict");
  assert.equal(next.get("owner", "alfred", runId)?.pending?.decisionId, "card-1");
  assert.equal(next.get("owner", "alfred", runId)?.state, "waiting");
  assert.equal(next.settle("owner", runId, "done", "early").status, "conflict");
  assert.equal(next.resume("owner", runId, "card-2").status, "conflict");
  assert.equal(next.resume("owner", runId, "card-1").status, "applied");
  assert.equal(next.wait("owner", runId, "card-2", "Again?").status, "applied");
  assert.equal(next.resume("owner", runId, "card-1").status, "duplicate");
  assert.equal(next.get("owner", "alfred", runId)?.pending?.decisionId, "card-2");
  assert.equal(next.resume("owner", runId, "card-2").status, "applied");
  assert.equal(next.get("owner", "alfred", runId)?.pending, undefined);
  assert.equal(next.append("owner", runId, "step-2", "finished").status, "applied");
  const final = next.settle("owner", runId, "done", "answer");
  assert.equal(final.status, "applied");
  const again = new Journal(open());
  assert.deepEqual(again.settle("owner", runId, "done", "answer"), { status: "duplicate", event: final.event });
  assert.equal(again.settle("owner", runId, "done", "replacement").status, "conflict");
  assert.equal(again.stop("owner", runId).status, "conflict");
  const backlog = again.readAfter("owner", "alfred", 3);
  assert.deepEqual(backlog.map((e) => e.id), [4, 5, 6, 7, 8, 9]);
  assert.deepEqual(backlog.map((e) => e.kind), ["waiting", "resumed", "waiting", "resumed", "progress", "done"]);
  assert.deepEqual(backlog.at(-1), final.event);
  assert.deepEqual(again.readAfter("owner", "alfred", 0), [...page, ...backlog]);
  for (const e of backlog) {
    assert.equal(e.principal, "owner");
    assert.equal(e.conversationId, "alfred");
    assert.equal(e.runId, runId);
    assert.equal(e.clientId, message.clientId);
    assert.equal(new Date(e.at).toISOString(), e.at);
  }
});

test("conversation pages preserve command associations across interleaved writers and reused keys", (t) => {
  const { open } = fixture(t);
  const first = new Journal(open());
  const second = new Journal(open());
  const runId = admit(first);
  assert.equal(second.admit("other", message).status, "accepted");
  assert.equal(second.admit("owner", { ...message, botId: "bot", clientId: "c-2" }).status, "accepted");
  assert.equal(first.claim("owner", runId).status, "applied");
  assert.equal(first.append("owner", runId, "step", "one").status, "applied");
  const page = second.readAfter("owner", "alfred", 0, 3);
  assert.deepEqual(page.map((e) => e.id), [1, 4, 5]);

  const another = second.admit("owner", { ...message, clientId: "c-3" });
  assert.equal(another.status, "accepted");
  const next = another.receipt.runId;
  assert.notEqual(next, runId);
  assert.equal(second.claim("owner", next).status, "applied");
  assert.equal(second.append("owner", next, "step", "two").status, "applied");
  assert.equal(first.settle("owner", runId, "failed", "no answer").status, "applied");
  assert.equal(second.settle("owner", next, "done", "answer").status, "applied");
  const rest = new Journal(open()).readAfter("owner", "alfred", 5);
  assert.deepEqual(rest.map((e) => [e.id, e.clientId, e.runId, e.kind]), [
    [6, "c-3", next, "accepted"],
    [7, "c-3", next, "claimed"],
    [8, "c-3", next, "progress"],
    [9, "c-1", runId, "failed"],
    [10, "c-3", next, "done"],
  ]);
});

test("stopping before claim or during a decision closes the run against late writers", (t) => {
  const { open } = fixture(t);
  const journal = new Journal(open());
  const late = new Journal(open());
  const runId = admit(journal);
  assert.equal(journal.claim("owner", runId).status, "applied");
  assert.equal(journal.wait("owner", runId, "card", "Proceed?").status, "applied");
  assert.equal(late.stop("other", runId).status, "missing");
  assert.equal(journal.stop("owner", runId).status, "applied");
  assert.equal(late.resume("owner", runId, "card").status, "conflict");
  assert.equal(late.append("owner", runId, "late", "text").status, "conflict");
  assert.equal(late.settle("owner", runId, "failed", "too late").status, "conflict");
  assert.equal(late.stop("owner", runId).status, "duplicate");
  assert.equal(late.get("owner", "alfred", runId)?.pending, undefined);
  const queued = journal.admit("owner", { ...message, clientId: "c-2" });
  assert.equal(queued.status, "accepted");
  assert.equal(journal.stop("owner", queued.receipt.runId).status, "applied");
  assert.equal(late.claim("owner", queued.receipt.runId).status, "conflict");
  assert.deepEqual(late.readAfter("owner", "alfred", 0).map((e) => e.id), [1, 2, 3, 4, 5, 6]);
});

test("an interrupted admission and failed commit leave prior state and the original cursor intact", (t) => {
  const { file, open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  const killed = spawnSync(process.execPath, [fileURLToPath(writer), file], { timeout: 10_000 });
  assert.equal(killed.status, 42, killed.stderr.toString());
  assert.equal(db.prepare("SELECT count(*) AS n FROM journal_commands").get()?.n, 1);
  const reader = open();
  reader.exec("BEGIN; SELECT * FROM journal_events");
  assert.throws(() => journal.admit("owner", { ...message, clientId: "blocked" }), /locked/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM journal_commands").get()?.n, 1);
  assert.throws(() => journal.claim("owner", runId), /locked/);
  assert.equal(db.isTransaction, false);
  reader.exec("ROLLBACK");
  assert.equal(journal.get("owner", "alfred", runId)?.state, "accepted");
  assert.equal(journal.claim("owner", runId).status, "applied");
  assert.deepEqual(journal.readAfter("owner", "alfred", 0).map((e) => e.id), [1, 2]);
});

test("invalid commands, principals and cursors cannot change the journal", (t) => {
  const { open } = fixture(t);
  const journal = new Journal(open());
  assert.throws(() => journal.admit("", message));
  assert.throws(() => journal.admit("owner\0", message));
  assert.throws(() => journal.admit("owner", { ...message, text: " " }));
  assert.throws(() => journal.admit("owner", { ...message, files: [{ path: "inbox/../a" }] }));
  assert.throws(() => journal.admit("owner", JSON.parse('{"type":"message.send","text":"hi","clientId":"c","principal":"other"}')));
  assert.throws(() => journal.readAfter("owner", "alfred", -1));
  assert.deepEqual(journal.readAfter("owner", "alfred", 0), []);
});

test("another module's schema survives initialization and incompatible journal formats fail closed", (t) => {
  const { open } = fixture(t);
  const db = open();
  db.exec("PRAGMA user_version = 9; CREATE TABLE other_data (n INTEGER); INSERT INTO other_data VALUES (7)");
  const journal = new Journal(db);
  const runId = admit(journal);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 9);
  assert.equal(db.prepare("SELECT n FROM other_data").get()?.n, 7);
  db.exec("UPDATE journal_meta SET version = 2");
  assert.throws(() => new Journal(open()), /schema/);
  assert.throws(() => journal.admit("owner", message), /schema/);
  db.exec("UPDATE journal_meta SET version = 1");
  assert.equal(new Journal(open()).get("owner", "alfred", runId)?.state, "accepted");
  db.exec("DROP TABLE journal_meta");
  assert.throws(() => new Journal(open()), /schema/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM journal_commands").get()?.n, 1);
});

test("corrupt bytes and malformed persisted intent cannot return a receipt or reset the database", (t) => {
  const { file, open } = fixture(t);
  const bytes = Buffer.from("unreadable sqlite database");
  fs.writeFileSync(file, bytes);
  assert.throws(() => new Journal(open()));
  assert.deepEqual(fs.readFileSync(file), bytes);

  const db = fixture(t).open();
  const journal = new Journal(db);
  const runId = admit(journal);
  db.exec("UPDATE journal_commands SET intent = '{}'");
  assert.throws(() => journal.admit("owner", message));
  assert.throws(() => journal.get("owner", "alfred", runId));
  assert.equal(db.prepare("SELECT count(*) AS n FROM journal_commands").get()?.n, 1);
});
