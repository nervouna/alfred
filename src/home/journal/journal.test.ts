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
import { transaction } from "./database.ts";
import { Journal } from "./index.ts";

const message = { type: "message.send", clientId: "c-1", text: "hello" } as const;
const follow = { type: "message.send", clientId: "follow", text: "  Add detail\nplease. " } as const;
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

test("a lost steering receipt survives a question, settlement and restart without replacing the request", (t) => {
  const { open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  const original = { runId, conversationId: "alfred", clientId: message.clientId };
  const receipt = { ...original, clientId: follow.clientId };
  assert.equal(journal.claim("owner", runId).status, "applied");
  const before = journal.readAfter("owner", "alfred", 0);
  const prior = journal.get("owner", "alfred", runId)!;
  assert.equal(prior.position, 2);
  assert.equal(journal.lookup("owner", follow), undefined);
  assert.deepEqual(journal.steer("owner", runId, prior.position, follow), { status: "accepted", receipt });
  db.close();

  const remote = new Journal(open());
  const retry = { ...follow, botId: "alfred", input: "text" as const };
  const duplicate = { status: "duplicate", receipt };
  const [event] = remote.readAfter("owner", "alfred", 2, 1);
  assert.deepEqual(event, {
    principal: "owner", ...receipt, id: 3, at: event?.at, kind: "steered", after: 2, text: follow.text,
  });
  assert.deepEqual(remote.get("owner", "alfred", runId), { ...prior, position: 3, steering: event });
  assert.equal(remote.wait("owner", runId, "card", "Proceed?").status, "applied");
  assert.deepEqual(remote.steer("owner", runId, 2, retry), duplicate);
  assert.equal(remote.get("owner", "alfred", runId)?.pending?.decisionId, "card");
  assert.equal(remote.resume("owner", runId, "card").status, "applied");
  assert.equal(remote.settle("owner", runId, "done", "answer").status, "applied");

  const final = open();
  const next = new Journal(final);
  assert.deepEqual(next.lookup("owner", retry), { ...duplicate, kind: "steered" });
  assert.deepEqual(next.lookup("owner", retry, runId), { ...duplicate, kind: "steered" });
  assert.deepEqual(next.lookup("owner", message), { status: "duplicate", kind: "accepted", receipt: original });
  assert.deepEqual(next.lookup("owner", { ...message, text: "changed" }), { status: "conflict" });
  assert.deepEqual(next.admit("owner", message), { status: "duplicate", receipt: original });
  assert.deepEqual(next.steer("owner", runId, 2, follow), duplicate);
  assert.deepEqual(next.get("owner", "alfred", runId), { ...prior, position: 6, state: "done", steering: event });
  const history = next.readAfter("owner", "alfred", 0);
  assert.deepEqual(history.slice(0, 3), [...before, event]);
  assert.deepEqual(history.map(e => [e.id, e.kind, e.clientId]), [
    [1, "accepted", "c-1"], [2, "claimed", "c-1"], [3, "steered", "follow"],
    [4, "waiting", "c-1"], [5, "resumed", "c-1"], [6, "done", "c-1"],
  ]);
  assert.deepEqual(next.readAfter("owner", "alfred", 2), history.slice(2));
  assert.deepEqual(next.readAfter("owner", "alfred", 6), []);
  assert.equal(final.prepare("SELECT count(*) AS n FROM journal_commands").get()?.n, 1);
  assert.equal(final.prepare("SELECT count(*) AS n FROM journal_events").get()?.n, 6);
});

test("steering requires the exact running position and cannot answer a card or take a second slot", (t) => {
  const { open } = fixture(t);
  const journal = new Journal(open());
  const late = new Journal(open());
  const runId = admit(journal);
  const steer = (position: number) => late.steer("owner", runId, position, follow).status;
  assert.equal(steer(1), "conflict");
  journal.claim("owner", runId);
  assert.equal(late.steer("other", runId, 2, follow).status, "conflict");
  assert.equal(late.steer("owner", runId, 2, { ...follow, botId: "bot" }).status, "conflict");
  journal.append("owner", runId, "step", "working");
  assert.equal(steer(2), "conflict");
  journal.wait("owner", runId, "card", "Proceed?");
  assert.equal(steer(4), "conflict");
  assert.equal(late.get("owner", "alfred", runId)?.pending?.decisionId, "card");
  journal.resume("owner", runId, "card");
  assert.equal(steer(3), "conflict");
  assert.equal(late.lookup("owner", follow), undefined);
  assert.equal(steer(5), "accepted");
  assert.equal(journal.append("owner", runId, "result", "finished").status, "applied");
  const another = { ...follow, clientId: "another" };
  assert.equal(journal.steer("owner", runId, 7, another).status, "conflict");
  assert.equal(journal.stop("owner", runId).status, "applied");
  assert.equal(steer(5), "duplicate");
  assert.equal(journal.lookup("owner", another), undefined);
  assert.deepEqual(late.readAfter("owner", "alfred", 5).map(e => e.kind), ["steered", "progress", "stopped"]);
  for (const outcome of ["stopped", "done", "failed"] as const) {
    const next = journal.admit("owner", { ...message, clientId: outcome });
    assert.equal(next.status, "accepted");
    const id = next.receipt.runId;
    journal.claim("owner", id);
    const terminal = outcome === "stopped" ? journal.stop("owner", id) : journal.settle("owner", id, outcome, "end");
    assert.equal(terminal.status, "applied");
    assert.equal(late.steer("owner", id, terminal.event.id, another).status, "conflict");
    assert.equal(journal.lookup("owner", another), undefined);
  }
});

test("only plain text is steerable and a failed commit leaves the client id and position free", (t) => {
  const { open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  journal.claim("owner", runId);
  for (const change of [
    { files: [{ path: "inbox/a" }] }, { input: "voice" }, { text: " \n/stop" }, { text: "" }, { text: "  " },
    { text: "a\0b" }, { text: "\ud800" }, { text: "a".repeat(20_001) }, { clientId: " " }, { runId },
  ]) {
    const input = JSON.parse(JSON.stringify({ ...follow, ...change }));
    assert.throws(() => journal.steer("owner", runId, 2, input));
  }
  assert.throws(() => journal.steer("", runId, 2, follow));
  assert.throws(() => journal.steer("owner", runId, 1.5, follow));
  const reader = open();
  reader.exec("BEGIN; SELECT * FROM journal_events");
  assert.throws(() => journal.steer("owner", runId, 2, follow), /locked/);
  assert.equal(db.isTransaction, false);
  reader.exec("ROLLBACK");
  const retry = new Journal(reader);
  assert.equal(retry.lookup("owner", follow), undefined);
  assert.deepEqual(retry.readAfter("owner", "alfred", 2), []);
  assert.equal(retry.steer("owner", runId, 2, follow).status, "accepted");
  assert.equal(journal.get("owner", "alfred", runId)?.position, 3);
});

test("one client id namespace spans both kinds and all conversations but not other principals", (t) => {
  const { open } = fixture(t);
  const journal = new Journal(open());
  const other = new Journal(open());
  const runId = admit(journal);
  journal.claim("owner", runId);
  const bot = other.admit("owner", { ...message, botId: "bot", clientId: "bot-id" });
  assert.equal(bot.status, "accepted");
  other.claim("owner", bot.receipt.runId);
  assert.equal(journal.steer("owner", runId, 2, message).status, "conflict");
  assert.equal(journal.steer("owner", runId, 2, { ...follow, clientId: "bot-id" }).status, "conflict");
  assert.equal(journal.steer("owner", runId, 2, follow).status, "accepted");
  assert.equal(other.admit("owner", follow).status, "conflict");
  assert.equal(other.admit("owner", { ...follow, botId: "bot" }).status, "conflict");
  assert.equal(other.lookup("owner", message, runId)?.status, "conflict");
  assert.equal(other.lookup("owner", follow, bot.receipt.runId)?.status, "conflict");
  assert.equal(other.steer("owner", bot.receipt.runId, 4, { ...follow, botId: "bot" }).status, "conflict");
  for (const change of [
    { text: follow.text.trim() }, { botId: "bot" }, { files: [{ path: "inbox/a" }] }, { input: "voice" as const },
  ]) {
    assert.equal(other.lookup("owner", { ...follow, ...change })?.status, "conflict");
  }
  assert.equal(other.steer("owner", runId, 2, { ...follow, text: "changed" }).status, "conflict");
  assert.equal(other.lookup("other", follow), undefined);
  const second = other.admit("other", message);
  assert.equal(second.status, "accepted");
  const id = second.receipt.runId;
  const claim = other.claim("other", id);
  assert.equal(claim.status, "applied");
  assert.equal(journal.steer("other", id, claim.event.id, follow).status, "accepted");
  assert.deepEqual(other.readAfter("other", "alfred", 0).map(e => e.runId), [id, id, id]);
  assert.deepEqual(other.readAfter("owner", "alfred", 0).map(e => e.id), [1, 2, 5]);
});

test("independent writers serialize steering with duplicates, rival inputs and original commands", async (t) => {
  for (const rival of ["follow", "other", "admit-follow"]) {
    const { file, open } = fixture(t);
    const db = open();
    const journal = new Journal(db);
    const runId = admit(journal);
    journal.claim("owner", runId);
    const results = await race(file, ["follow", rival], runId);
    const loser = rival === "follow" ? "duplicate" : "conflict";
    assert.deepEqual(results.map(result => result.status).sort(), ["accepted", loser]);
    if (rival === "follow") assert.deepEqual(results[0].receipt, results[1].receipt);
    const winner = results.find(result => result.status === "accepted").receipt;
    const history = journal.readAfter("owner", winner.conversationId, 2);
    assert.deepEqual(history.map(e => [e.id, e.clientId, e.runId]), [[3, winner.clientId, winner.runId]]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM journal_events").get()?.n, 3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM journal_commands").get()?.n, winner.runId === runId ? 1 : 2);
  }
});

test("a competing terminal action follows steering or prevents it entirely", async (t) => {
  for (const action of ["stop", "settle"]) {
    const { file, open } = fixture(t);
    const journal = new Journal(open());
    const runId = admit(journal);
    journal.claim("owner", runId);
    const [input, terminal] = await race(file, ["follow", action], runId);
    assert.equal(terminal.status, "applied");
    const last = action === "stop" ? "stopped" : "done";
    const tail = journal.readAfter("owner", "alfred", 2);
    if (input.status === "accepted") {
      assert.deepEqual(tail.map(e => e.kind), ["steered", last]);
    } else {
      assert.equal(input.status, "conflict");
      assert.deepEqual(tail, [terminal.event]);
    }
    const late = { ...follow, clientId: "late" };
    assert.equal(journal.steer("owner", runId, terminal.event.id, late).status, "conflict");
    assert.equal(journal.lookup("owner", late), undefined);
  }
});

test("malformed or partial steering history cannot yield a receipt, a cursor page or a transition", (t) => {
  const { open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  journal.claim("owner", runId);
  assert.equal(journal.steer("owner", runId, 2, follow).status, "accepted");
  assert.equal(journal.append("owner", runId, "next", "working").status, "applied");
  const original = db.prepare("SELECT * FROM journal_events WHERE id=3").get()!;
  for (const sql of [
    "UPDATE journal_events SET body='{}' WHERE id=3",
    "UPDATE journal_events SET eventKey='progress:follow' WHERE id=3",
    "UPDATE journal_events SET body=json_set(body,'$.after',1) WHERE id=3",
    "UPDATE journal_events SET body=json_set(body,'$.text','/stop') WHERE id=3",
    "UPDATE journal_events SET body=json_set(body,'$.clientId','c-1') WHERE id=3",
    "UPDATE journal_events SET body=json_set(body,'$.files',json('[]')) WHERE id=3",
    "DELETE FROM journal_events WHERE id=3",
  ]) {
    db.exec(sql);
    assert.throws(() => journal.get("owner", "alfred", runId), sql);
    assert.throws(() => journal.lookup("owner", follow), sql);
    assert.throws(() => journal.readAfter("owner", "alfred", 3), sql);
    assert.throws(() => journal.steer("owner", runId, 2, follow), sql);
    assert.throws(() => journal.stop("owner", runId), sql);
    db.prepare("INSERT OR REPLACE INTO journal_events VALUES (?, ?, ?, ?, ?)")
      .run(3, runId, original.eventKey!, original.at!, original.body!);
  }
  assert.equal(journal.stop("owner", runId).status, "applied");
});

test("a legacy journal is readable without writes and a partial steering index layout is rejected", (t) => {
  const { file, open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  journal.claim("owner", runId);
  const events = journal.readAfter("owner", "alfred", 0);
  const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'journal_steering_*' ORDER BY name");
  assert.equal(indexes.all().length, 2);
  db.exec("DROP INDEX journal_steering_key");
  assert.throws(() => new Journal(open()), /schema/);
  assert.throws(() => journal.lookup("owner", message), /schema/);
  db.exec("DROP INDEX journal_steering_body");
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    const count = transaction(reader, "read", () => reader.prepare("SELECT count(*) AS n FROM journal_events").get());
    assert.equal(count?.n, 2);
    assert.equal(indexes.all().length, 0);
  } finally {
    reader.close();
  }
  const next = new Journal(open());
  assert.deepEqual(next.readAfter("owner", "alfred", 0), events);
  assert.equal(next.steer("owner", runId, 2, follow).status, "accepted");
  assert.equal(indexes.all().length, 2);
  assert.deepEqual(journal.readAfter("owner", "alfred", 0, 2), events);
  assert.equal(journal.lookup("owner", follow)?.status, "duplicate");
});

test("moving either end of the journal cannot hide a gap behind an unchanged event count", (t) => {
  for (const [before, after] of [[1, 0], [3, 4]] as const) {
    const { open } = fixture(t);
    const db = open();
    const journal = new Journal(db);
    const runId = admit(journal);
    journal.claim("owner", runId);
    assert.equal(journal.steer("owner", runId, 2, follow).status, "accepted");
    const reader = new Journal(open());
    assert.equal(db.prepare("UPDATE journal_events SET id = ? WHERE id = ?").run(after, before).changes, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM journal_events").get()?.n, 3);
    assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='journal_events'").get()?.seq, 3);
    assert.throws(() => reader.lookup("owner", { ...message, clientId: "fresh" }));
    assert.throws(() => reader.get("owner", "alfred", runId));
    assert.throws(() => reader.readAfter("owner", "alfred", 2));
    assert.throws(() => reader.steer("owner", runId, 2, follow));
  }
});

test("an orphaned run cannot disappear from a page or look like an unused steering id", (t) => {
  const { open } = fixture(t);
  const db = open();
  const journal = new Journal(db);
  const runId = admit(journal);
  journal.claim("owner", runId);
  assert.equal(journal.steer("owner", runId, 2, follow).status, "accepted");
  const reader = new Journal(open());
  db.exec("PRAGMA foreign_keys=OFF");
  assert.equal(db.prepare("DELETE FROM journal_commands WHERE runId = ?").run(runId).changes, 1);
  db.exec("PRAGMA foreign_keys=ON");
  assert.throws(() => reader.get("owner", "alfred", runId));
  assert.throws(() => reader.readAfter("owner", "alfred", 2, 1));
  assert.throws(() => reader.lookup("owner", follow));
  assert.throws(() => reader.admit("owner", follow));
  assert.throws(() => reader.stop("owner", runId));
});
