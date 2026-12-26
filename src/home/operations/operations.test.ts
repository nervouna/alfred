import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";

import { CARD_MAX_CHARS } from "../../agent/external-confirm.ts";
import { escapeMarkdown } from "../../agent/literal-text.ts";
import type { QuestionOutcome } from "../../agent/questions.ts";
import type { Question } from "../../api/schema.ts";
import { HomeOperations, type OperationHost, type OperationRun, type WriteReceipt, type WriteRequest } from "./index.ts";
import { call, run, written } from "./fixtures.ts";

const id = "op-1";
const bytes = Buffer.byteLength(call.input.content);
const success = { operationId: id, outcome: "written", bytes };

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "home-operation-"));
  const workspace = path.join(dir, "workspace");
  const file = path.join(dir, "core.db");
  fs.mkdirSync(workspace);
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls: WriteRequest[] = [];
  const facts: { run?: OperationRun; now: number; receipt?: WriteReceipt } = { run: structuredClone(run), now: 1000 };
  const host: OperationHost = {
    workspace,
    now: () => facts.now,
    current: () => facts.run,
    dispatch: async (request) => {
      calls.push(request);
      return written(request);
    },
    lookup: async () => facts.receipt,
  };
  function open(overrides: Partial<OperationHost> = {}) {
    const db = new DatabaseSync(file);
    connections.push(db);
    return { db, ops: new HomeOperations(db, { ...host, ...overrides }) };
  }
  return { ...open(), open, calls, facts, host, workspace, file, dir };
}

function propose(ops: HomeOperations, operationId = id) {
  const proposal = ops.propose(operationId, call);
  assert.equal(proposal.outcome, "waiting");
  assert.ok(proposal.card);
  return proposal.card;
}

function tap(card: Question, label = "确认"): QuestionOutcome {
  return { via: "tap", answers: { [card.question]: label } };
}

function approve(ops: HomeOperations, operationId = id) {
  const card = propose(ops, operationId);
  assert.equal(ops.answer(operationId, call, tap(card)).outcome, "approved");
  return card;
}

test("the original literal card and intent survive reconnect, one tap, and a restart before use", async (t) => {
  const { ops, db, open, calls } = fixture(t);
  const other = open();
  const card = propose(ops);
  assert.deepEqual(card.options.map((option) => option.label), ["确认", "不要"]);
  assert.equal(card.header, "外部操作");
  assert.equal(card.multiSelect, false);
  assert.ok(card.question.includes(escapeMarkdown("home / computer_write")));
  assert.ok(card.question.includes(escapeMarkdown("computer：scratch-1\npath：notes/message.txt")));
  assert.ok(card.question.endsWith(escapeMarkdown("content：\n│ [你好](https://example.org)\n│ path：elsewhere")));
  assert.equal(JSON.parse(String(other.db.prepare("SELECT card FROM operation_writes").get()?.card)).question, card.question);
  const original = structuredClone(card);
  card.question = "replacement";
  assert.deepEqual(propose(other.ops), original);
  assert.equal(ops.answer(id, call, tap(original)).outcome, "approved");
  assert.equal(other.ops.answer(id, call, tap(original)).outcome, "approved");
  assert.equal(calls.length, 0);
  db.close();
  other.db.close();
  const restarted = open().ops;
  assert.deepEqual(await restarted.execute(id, call), success);
  assert.deepEqual(await open().ops.execute(id, call), success);
  const conflict = { ...call, input: { ...call.input, content: "not written" } };
  assert.equal((await restarted.execute(id, conflict)).outcome, "refused");
  assert.equal(restarted.answer(id, conflict, tap(original)).outcome, "refused");
  assert.equal(calls.length, 1);
  const [request] = calls;
  assert.ok(request && Object.isFrozen(request));
  assert.equal(request.content, call.input.content);
  assert.equal(request.path, call.input.path);
  assert.equal(request.computerId, call.input.computer);
  assert.equal(request.profile, "operate");
  assert.equal(request.grantRevision, 7);
  assert.deepEqual(restarted.unresolved(), []);
});

test("unknown, nested, ambiguous and invisible input never creates an approval", async (t) => {
  const { ops, calls } = fixture(t);
  const { input } = call;
  const invalid: unknown[] = [
    null, [], { ...call, name: "computer_exec" }, { ...call, name: "constructor" },
    { ...call, actor: "main" }, { ...call, input: { ...input, append: true } },
    { ...call, input: { ...input, profile: "operate" } }, { ...call, input: { ...input, replayable: true } },
    { ...call, input: { ...input, content: { value: "text" } } }, { ...call, input: { ...input, computer: ["scratch-1"] } },
    { ...call, input: { ...input, computer: "scratch" } }, { ...call, input: { ...input, computer: "scratch-1 " } },
    { ...call, input: Object.create(input) }, { ...call, input: Object.defineProperty({ ...input }, "extra", { value: true }) },
    { ...call, input: { ...input, get path() { throw new Error("private"); } } },
  ];
  for (const content of ["", "\u200b", "a\u202eb", "a\u2069b", "\ud800", "a\rb", "\0", "a\ufe0fb", "a\t", "a".repeat(CARD_MAX_CHARS), "*".repeat(CARD_MAX_CHARS / 2)]) {
    invalid.push({ ...call, input: { ...input, content } });
  }
  for (const value of ["", "/absolute", "../../secret", "a/../b", ".git/config", "dir//b", "one\ntwo", "x\\y", "a "]) {
    invalid.push({ ...call, input: { ...input, path: value } });
  }
  for (const bad of invalid) {
    assert.equal(ops.propose(id, bad).outcome, "refused");
    assert.equal((await ops.execute(id, bad)).outcome, "refused");
  }
  assert.deepEqual(ops.unresolved(), []);
  assert.equal(calls.length, 0);
});

test("typed 确认, declines, cancelled questions, extra answers and stale cards never approve", async (t) => {
  const { ops, calls, open } = fixture(t);
  const stale = propose(ops, "other");
  const answers = [
    (card: Question) => ({ ...tap(card), via: "typed" }),
    (card: Question) => tap(card, "不要"),
    () => ({ cancelled: true }),
    (card: Question) => ({ via: "tap", answers: { [card.question]: "确认", other: "确认" } }),
    (card: Question) => ({ ...tap(card), input: call.input }),
    () => tap(stale),
  ];
  for (const [index, answer] of answers.entries()) {
    const key = `approval-${index}`;
    const card = propose(ops, key);
    assert.notEqual(card.question, stale.question);
    const result = ops.answer(key, call, answer(card) as QuestionOutcome);
    assert.equal(result.outcome, index === 1 ? "declined" : "refused");
    const other = open().ops;
    assert.deepEqual(other.answer(key, call, tap(card)), result);
    assert.deepEqual(await other.execute(key, call), result);
  }
  assert.equal(calls.length, 0);
});

test("arguments cannot change while waiting or after the decision", async (t) => {
  const { ops, open, calls } = fixture(t);
  const changed = structuredClone(call);
  const card = ops.propose(id, changed).card;
  assert.ok(card);
  changed.input.content += "more";
  assert.equal(ops.answer(id, changed, tap(card)).outcome, "refused");
  await ops.execute(id, call);
  const mutations = [{ path: "other" }, { computer: "other" }, { content: ["nested"] }, { content: "changed" }, { extra: 1 }];
  for (const [index, patch] of mutations.entries()) {
    const key = `changed-${index}`;
    approve(ops, key);
    const bad = { ...call, input: { ...call.input, ...patch } };
    assert.equal((await open().ops.execute(key, bad)).outcome, "refused");
    await ops.execute(key, call);
  }
  assert.equal(calls.length, 0);
});

test("only a current, registered, unlocked grant and the original attended main actor count at every boundary", async (t) => {
  const { ops, open, calls, facts } = fixture(t);
  const changes: Partial<OperationRun>[] = [
    { authenticatedOwner: false }, { active: false }, { attended: false }, { actor: "child" }, { actor: "nested" },
    { actor: "unknown" as OperationRun["actor"] }, { tools: ["Read"] }, { computer: undefined },
    { computer: { ...run.computer, registered: false } }, { computer: { ...run.computer, scratch: false } },
    { computer: { ...run.computer, unlocked: false } }, { computer: { ...run.computer, profile: "observe" } },
    { computer: { ...run.computer, botId: "other" } }, { computer: { ...run.computer, computerId: "other" } },
    { computer: { ...run.computer, grantRevision: 0 } },
  ];
  for (const change of changes) {
    facts.run = { ...run, ...change };
    assert.equal(ops.propose(id, call).outcome, "refused");
  }
  changes.push({ principal: "other" }, { conversationId: "other" }, { runId: "other" }, { botId: "other" });
  changes.push({ computer: { ...run.computer, grantRevision: 9 } });
  const other = open().ops;
  for (const [index, change] of changes.entries()) {
    const key = `parked-${index}`;
    const ready = `approved-${index}`;
    facts.run = run;
    const card = propose(ops, key);
    approve(ops, ready);
    facts.run = undefined;
    assert.equal(other.propose(key, call).card, undefined);
    facts.run = { ...run, ...change };
    assert.equal(other.answer(key, call, tap(card)).outcome, "refused");
    assert.equal((await other.execute(ready, call)).outcome, "refused");
    await other.execute(key, call);
  }
  assert.equal(calls.length, 0);
});

test("a lost authority source and expired waits or decisions fail closed", async (t) => {
  const { ops, calls, open, facts } = fixture(t);
  const card = propose(ops);
  approve(ops, "ready");
  approve(ops, "lost");
  approve(ops, "error");
  const unavailable = open({ current() { throw new Error("private"); } }).ops;
  assert.equal((await unavailable.execute("error", call)).outcome, "refused");
  facts.run = undefined;
  assert.equal((await ops.execute("lost", call)).outcome, "refused");
  facts.run = run;
  facts.now += 60 * 60 * 1000;
  assert.equal(ops.answer(id, call, tap(card)).outcome, "expired");
  assert.equal((await ops.execute("ready", call)).outcome, "expired");
  assert.equal(calls.length, 0);
});

test("two connections race a duplicate tap against stop both before and after dispatch", async (t) => {
  const { ops, calls, open, facts } = fixture(t);
  const pending = Promise.withResolvers<WriteReceipt>();
  const other = open({
    dispatch: (request) => {
      calls.push(request);
      return pending.promise;
    },
  }).ops;
  const card = propose(ops);
  other.stop(id);
  assert.equal(ops.answer(id, call, tap(card)).outcome, "stopped");
  assert.equal((await ops.execute(id, call)).outcome, "stopped");
  const next = approve(other, "ready");
  ops.stop("ready");
  other.answer("ready", call, tap(next));
  assert.equal((await other.execute("ready", call)).outcome, "stopped");
  assert.equal(calls.length, 0);
  const active = approve(ops, "sent");
  const launched = other.execute("sent", call);
  assert.equal(calls.length, 1);
  assert.equal(ops.answer("sent", call, tap(active)).outcome, "uncertain");
  assert.equal((await ops.execute("sent", call)).outcome, "uncertain");
  assert.equal(ops.stop("sent").outcome, "uncertain");
  pending.resolve(written(calls[0]!));
  assert.equal((await launched).outcome, "uncertain");
  assert.equal((await open().ops.execute("sent", call)).outcome, "uncertain");
  facts.receipt = written(calls[0]!);
  facts.run = { ...run, active: false };
  assert.equal((await ops.reconcile("sent")).outcome, "written");
  assert.equal(calls.length, 1);
});

test("a fresh check immediately before dispatch sees a revocation after the durable claim", async (t) => {
  const { ops, calls, open } = fixture(t);
  approve(ops);
  const { db, ops: other } = open({
    current: () => db.prepare("SELECT 1 FROM operation_writes WHERE phase = 'uncertain'").get() ? undefined : run,
  });
  assert.equal((await other.execute(id, call)).outcome, "refused");
  assert.equal(calls.length, 0);
});

for (const [point, expected] of [
  ["inserting", undefined], ["intent", "waiting"], ["decision", "approved"], ["sent", "uncertain"], ["effect", "uncertain"], ["receipt", "written"],
] as const) {
  test(`hard interruption at ${point} retains only committed work and never replays a started write`, async (t) => {
    const { file, db, open, calls, facts } = fixture(t);
    db.close();
    const worker = spawnSync(process.execPath, [path.join(import.meta.dirname, "interrupt.ts"), file, point], {
      timeout: 15000,
      encoding: "utf8",
      env: { HOME: path.dirname(file), ALFRED_STATE_DIR: path.dirname(file), ALFRED_WORKSPACE: path.join(path.dirname(file), "workspace") },
    });
    assert.equal(worker.signal, "SIGKILL", worker.stderr);
    const { ops } = open();
    assert.equal(ops.inspect(id)?.outcome, expected);
    const dispatched = fs.existsSync(file + ".calls") ? fs.readFileSync(file + ".calls", "utf8").length : 0;
    assert.equal(dispatched, expected === "uncertain" || expected === "written" ? 1 : 0);
    assert.equal(fs.existsSync(file + ".effect"), point === "effect" || point === "receipt");
    if (expected === undefined || expected === "waiting") approve(ops);
    const result = await ops.execute(id, call);
    if (expected === "uncertain") {
      assert.equal(result.outcome, "uncertain");
      assert.deepEqual(ops.unresolved(), [result]);
      assert.deepEqual(await ops.reconcile(id), result);
      if (point === "effect") {
        facts.receipt = JSON.parse(fs.readFileSync(file + ".effect", "utf8"));
        assert.deepEqual(await ops.reconcile(id), success);
        assert.deepEqual(await open().ops.execute(id, call), success);
      }
    } else {
      assert.deepEqual(result, success);
    }
    assert.equal(calls.length + dispatched, 1);
  });
}

test("reconciliation is explicit and scoped to a matching receipt, applied once across two connections", async (t) => {
  const { calls, ops, open, facts } = fixture(t);
  let lookups = 0;
  const other = open({
    dispatch: async (request) => {
      calls.push(request);
      throw new Error(request.content);
    },
    lookup: async () => {
      lookups++;
      return facts.receipt;
    },
  }).ops;
  propose(ops);
  await other.reconcile(id);
  approve(ops);
  await other.reconcile(id);
  assert.equal(lookups, 0);
  const uncertain = await other.execute(id, call);
  assert.deepEqual(uncertain, { operationId: id, outcome: "uncertain", bytes: 0 });
  const receipt = written(calls[0]!);
  for (const patch of [
    { operationId: "other" }, { computerId: "other" }, { intentId: "other" }, { bytes: bytes + 1 }, { outcome: "ignored" }, { stdout: "private" },
  ]) {
    facts.receipt = { ...receipt, ...patch } as WriteReceipt;
    assert.deepEqual(await other.reconcile(id), uncertain);
  }
  const later = Promise.withResolvers<WriteReceipt>();
  const recovery = open({ lookup: () => later.promise }).ops.reconcile(id);
  facts.receipt = receipt;
  assert.deepEqual(await other.reconcile(id), success);
  later.resolve({ ...receipt, outcome: "failed", bytes: 0 });
  assert.deepEqual(await recovery, success);
  assert.deepEqual(await ops.execute(id, call), success);
  assert.deepEqual(ops.unresolved(), []);
  assert.equal(calls.length, 1);
});

test("late rejected and empty lookups return the receipt committed by a second connection", async (t) => {
  const { ops, open, calls, facts } = fixture(t);
  const rejected = Promise.withResolvers<WriteReceipt>();
  const empty = Promise.withResolvers<WriteReceipt | undefined>();
  const other = open({
    dispatch: async (request) => {
      calls.push(request);
      return undefined;
    },
    lookup: () => rejected.promise,
  }).ops;
  approve(ops);
  assert.equal((await other.execute(id, call)).outcome, "uncertain");
  const failedLookup = other.reconcile(id);
  const emptyLookup = open({ lookup: () => empty.promise }).ops.reconcile(id);
  facts.receipt = written(calls[0]!);
  assert.deepEqual(await ops.reconcile(id), success);
  rejected.reject(new Error("connection closed"));
  empty.resolve(undefined);
  assert.deepEqual(await failedLookup, success);
  assert.deepEqual(await emptyLookup, success);
  assert.deepEqual(other.inspect(id), success);
  assert.deepEqual(await other.execute(id, call), success);
  assert.equal(calls.length, 1);
});

test("a failure receipt is retained and cannot be overwritten or retried", async (t) => {
  const { ops, open, calls } = fixture(t);
  approve(ops);
  const other = open({
    dispatch: async (request) => {
      calls.push(request);
      return { ...written(request), outcome: "failed", bytes: 0 };
    },
  }).ops;
  const failed = await other.execute(id, call);
  assert.deepEqual(failed, { operationId: id, outcome: "failed", bytes: 0 });
  assert.deepEqual(await ops.reconcile(id), failed);
  assert.deepEqual(await ops.execute(id, call), failed);
  assert.equal(calls.length, 1);
});

test("failed persistence cannot present an intent or send, and a lost receipt remains uncertain", async (t) => {
  const { db, ops, calls, open } = fixture(t);
  db.exec("CREATE TRIGGER block_card BEFORE INSERT ON operation_writes BEGIN SELECT RAISE(ABORT, 'private'); END");
  assert.throws(() => ops.propose(id, call), /^Error: Operation storage unavailable$/);
  db.exec("DROP TRIGGER block_card");
  const card = propose(ops);
  db.exec("CREATE TRIGGER block_decision BEFORE UPDATE ON operation_writes BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => ops.answer(id, call, tap(card)), /Operation storage unavailable/);
  db.exec("DROP TRIGGER block_decision");
  assert.equal(open().ops.inspect(id)?.outcome, "waiting");
  approve(ops);
  db.exec("BEGIN");
  await assert.rejects(ops.execute(id, call), /Operation storage unavailable/);
  assert.ok(db.isTransaction);
  db.exec("ROLLBACK");
  db.exec("CREATE TRIGGER block_start BEFORE UPDATE ON operation_writes BEGIN SELECT RAISE(ABORT, 'private'); END");
  await assert.rejects(ops.execute(id, call), /Operation storage unavailable/);
  assert.equal(calls.length, 0);
  db.exec("DROP TRIGGER block_start");
  db.exec("CREATE TRIGGER block_receipt BEFORE UPDATE OF receipt ON operation_writes BEGIN SELECT RAISE(ABORT, 'private'); END");
  assert.equal((await ops.execute(id, call)).outcome, "uncertain");
  assert.equal((await open().ops.execute(id, call)).outcome, "uncertain");
  assert.equal(calls.length, 1);
});

test("corrupt rows and unsupported versions cannot authorize a write", async (t) => {
  const { db, ops, open, calls } = fixture(t);
  approve(ops);
  db.exec("UPDATE operation_writes SET card = '{}'");
  await assert.rejects(ops.execute(id, call), /Operation storage unavailable/);
  db.exec("UPDATE operation_schema SET version = 2");
  assert.throws(() => open(), /Operation storage unavailable/);
  assert.equal(calls.length, 0);
});

test("only the trusted Read check repeats and every invocation rechecks the live workspace and actor", (t) => {
  const { ops, open, facts, calls, workspace, dir } = fixture(t);
  const read = (file_path: string) => ({ name: "Read", input: { file_path } });
  const request = read("notes/book.txt");
  const next = open().ops;
  assert.equal(ops.checkRead(request), true);
  facts.run = { ...run, actor: "child", attended: false, tools: ["Read"] };
  assert.equal(next.checkRead(request), true);
  fs.symlinkSync(dir, path.join(workspace, "notes"));
  assert.equal(ops.checkRead(request), false);
  fs.mkdirSync(path.join(workspace, ".git"));
  fs.symlinkSync(path.join(workspace, ".git"), path.join(workspace, "hidden"));
  for (const bad of [
    read("../book.txt"), read("hidden/config"), read(".Git/config"), read("a.PDF"), read(""), read("a\0"),
    { ...request, name: "Write" }, { ...request, name: "unknown" }, { ...request, replayable: true },
    { ...request, input: { file_path: ["file"] } }, { ...request, input: { file_path: "file", pages: "1" } }, call,
  ]) assert.equal(next.checkRead(bad), false);
  facts.run = { ...run, tools: [] };
  assert.equal(next.checkRead(read("file")), false);
  assert.equal(calls.length, 0);
});

test("independent workers answering and executing the same proposal dispatch exactly once", { timeout: 15000 }, async (t) => {
  const { file, ops, workspace, dir } = fixture(t);
  propose(ops);
  const workers = [1, 2].map(() => new Worker(new URL("./interrupt.ts", import.meta.url), {
    argv: [file, "compete"],
    env: { HOME: dir, ALFRED_STATE_DIR: dir, ALFRED_WORKSPACE: workspace },
  }));
  t.after(async () => {
    for (const worker of workers) await worker.terminate();
  });
  await Promise.all(workers.map((worker) => once(worker, "message")));
  const exits = workers.map((worker) => once(worker, "exit"));
  for (const worker of workers) worker.postMessage("tap");
  assert.deepEqual(await Promise.all(exits), [[0], [0]]);
  assert.equal(fs.readFileSync(file + ".calls", "utf8"), "1");
  assert.deepEqual(ops.inspect(id), success);
});
