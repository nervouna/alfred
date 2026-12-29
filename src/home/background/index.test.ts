import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { Budget } from "../budget/index.ts";
import { ModelPolicy, type Assignment, type Choice, type ModelRequest } from "../models/index.ts";
import type { Grant, Receipt } from "./index.ts";

const root = mkdtempSync(join(tmpdir(), "background-"));
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = join(root, "workspace");
const denied: string[] = [];
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name.startsWith("@anthropic-ai/claude-agent-sdk")) {
      denied.push(name);
      throw new Error("Former SDK unavailable");
    }
    return next(name, context);
  },
});
after(() => {
  hooks.deregister();
  rmSync(root, { recursive: true, force: true });
  assert.deepEqual(denied, []);
});
const { Background } = await import("./index.ts");

const parent = { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary", turn: "a2b3c4" } as const;
const primary: Choice = { provider: "cedar", model: "cedar-1", disclose: ["text"] };
const specialist: Choice = { provider: "maple", model: "maple-2", disclose: ["project"] };
const report = { result: { kind: "report", text: "A private finding." }, micros: 8 };
const answer = { result: { kind: "answer", text: "The chat reply." }, micros: 15 };
const timeout = 10_000;

function fixture(t: TestContext, runCapMicros = 200) {
  const directory = mkdtempSync(join(root, "case-"));
  const limits = { timeZone: "UTC", dayMicros: 500, monthMicros: 1000 };
  const clock = { at: Date.parse("2026-01-01T00:00:00Z"), current: true };
  const now = () => new Date(clock.at);
  const grants = new Map<string, Grant>();
  const choices = new Map<string, Choice>([[parent.turn, primary]]);
  const calls: { request: ModelRequest; attemptId: string; signal: AbortSignal }[] = [];
  const replies = new Map<string, () => Promise<Receipt>>();
  const approved = (grantId: string) => {
    const grant: Grant = {
      grantId, parent: { ...parent }, role: "specialist", brief: "Check " + grantId, maxMicros: 40,
      provider: specialist.provider, model: specialist.model, expiresAt: clock.at + 60_000,
    };
    grants.set(grantId, structuredClone(grant));
    choices.set(grantId, specialist);
    return grant;
  };
  function hold(text: string) {
    const started = Promise.withResolvers<AbortSignal>();
    const received = Promise.withResolvers<Receipt>();
    replies.set(text, () => {
      started.resolve(calls.at(-1)!.signal);
      return received.promise;
    });
    return { started: started.promise, resolve: received.resolve, reject: received.reject };
  }
  const policy = { now, limits: () => limits };
  const authority = {
    grant: (id: string) => grants.get(id),
    choice: (id: string, role: Assignment["role"]) => {
      assert.equal(role, id === parent.turn ? "primary" : "specialist");
      return choices.get(id);
    },
  };
  async function open(dir = directory) {
    const db = new DatabaseSync(join(dir, "core.sqlite"));
    const budget = new Budget(db, policy);
    const models = new ModelPolicy(db, () => clock.at);
    const background = await Background.open({
      db, models, budget, directory: dir, parent, runCapMicros, now, current: () => clock.current,
      grant: id => authority.grant(id), choice: (id, role) => authority.choice(id, role),
      async invoke(request, attemptId, signal) {
        assert.equal(this, undefined);
        calls.push({ request, attemptId, signal });
        const [fact] = request.facts;
        assert.ok(fact && "text" in fact);
        const reply = replies.get(fact.text);
        if (reply) return reply();
        return fact.kind === "project" ? report : answer;
      },
    });
    const close = async () => {
      if (!db.isOpen) return;
      await background.close();
      db.close();
    };
    t.after(close);
    return {
      background, db, models, budget, close,
      list: () => background.list(parent),
      submit: (name: string) => background.submit(parent, approved(name)),
      wait: (id: string) => background.wait(parent, id),
      spend: () => budget.report(parent.principal, parent.turn),
    };
  }
  return { directory, limits, clock, grants, choices, calls, replies, authority, approved, hold, open };
}

test("two starting slots, stable identities, queued stop and revalidation on release", { timeout }, async t => {
  const f = fixture(t);
  const { background, list, submit, wait, spend, models, budget, close } = await f.open();
  const first = f.hold("Check first");
  const second = f.hold("Check second");
  const input = f.approved("first");
  const a = background.submit(parent, input);
  input.brief = "An unapproved revision";
  assert.throws(() => background.submit(parent, input));
  assert.equal(background.submit(parent, f.grants.get("first")!), a);
  const b = submit("second");
  const c = submit("cancel");
  const d = submit("withdraw");
  const e = submit("last");
  assert.deepEqual(list().map(row => row.status), ["starting", "starting", "queued", "queued", "queued"]);
  assert.equal(new Set([parent.turn, ...list().map(row => row.id)]).size, 6);
  await Promise.all([first.started, second.started]);
  assert.equal(spend().pending.length, 2);
  assert.equal(spend().runMicros, 80n);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.find(c => c.request.facts[0]?.ref === "brief." + a)?.request.facts,
    [{ kind: "project", ref: "brief." + a, text: "Check first" }]);
  assert.equal(await background.stop(parent, c), true);
  f.grants.delete("withdraw");
  second.resolve(report);
  assert.equal((await wait(e)).status, "done");
  assert.equal((await wait(b)).actualMicros, 8);
  assert.equal((await wait(c)).reason, "cancelled");
  assert.equal((await wait(d)).reason, "withdrawn");
  assert.equal(spend().pending.length, 1);
  assert.equal(spend().dayMicros, 56n);
  assert.equal(f.calls.length, 3);
  first.resolve(report);
  const completed = await wait(a);
  assert.equal(completed.status, "done");
  assert.equal(completed.report, report.result.text);
  assert.equal(completed.parentRunId, parent.turn);
  assert.deepEqual(completed.grant, f.grants.get("first"));
  assert.deepEqual(models.inspect({ ...parent, turn: a, role: "specialist" })?.choice, specialist);
  assert.deepEqual(list().map(row => row.id), [a, b, c, d, e]);
  const charge = budget.inspect(parent.principal, completed.attemptId!);
  assert.ok(charge);
  assert.equal(charge.purpose, "background." + a);
  assert.equal(charge.runId, parent.turn);
  assert.equal(budget.settle(charge, report.micros), "settled");
  assert.throws(() => budget.settle(charge, report.micros + 1), /conflict/);
  assert.equal(background.submit(parent, completed.grant), a);
  assert.deepEqual(await wait(a), completed);
  assert.equal(await background.stop(parent, a), false);
  assert.equal(f.calls.length, 3);
  assert.equal(spend().runMicros, 24n);
  assert.equal(spend().monthMicros, 24n);
  assert.deepEqual(spend().pending, []);
  await close();
  const storage = await openNodeSqliteStorage(join(f.directory, parent.turn + ".sqlite"));
  try {
    const anchors = await storage.scanTasks({ kind: "home.background" }, 10, undefined, context);
    const expected = [a, b, e].map(id => ({ id, provider: specialist.provider, model: specialist.model }));
    assert.deepEqual(anchors.items.map(task => task.input), expected);
  } finally {
    await storage.close(context);
  }
});

test("Pi foreground abort spares both owned conversations and a targeted abort reaches only one", { timeout }, async t => {
  const f = fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("No live requests"); });
  const { background, submit, wait, list, spend, close } = await f.open();
  const chat = f.hold("Hello");
  const first = f.hold("Check first");
  const second = f.hold("Check second");
  const foreground = background.foreground(parent, "Hello", 60);
  const chatSignal = await chat.started;
  const a = submit("first");
  const b = submit("second");
  const firstSignal = await first.started;
  const secondSignal = await second.started;
  assert.equal(spend().runMicros, 140n);
  await background.interrupt(parent);
  assert.equal(await foreground, "stopped");
  assert.equal(chatSignal.aborted, true);
  assert.equal(firstSignal.aborted, false);
  assert.equal(secondSignal.aborted, false);
  chat.resolve(answer);
  assert.equal(await background.stop(parent, a), true);
  assert.equal(firstSignal.aborted, true);
  assert.equal(secondSignal.aborted, false);
  assert.equal((await wait(a)).status, "stopped");
  assert.equal(list()[1]?.status, "running");
  first.resolve(report);
  first.resolve(report);
  second.resolve(report);
  assert.equal((await wait(b)).status, "done");
  assert.deepEqual(list().map(row => row.report), [null, report.result.text]);
  assert.deepEqual(list().map(row => row.actualMicros), [8, 8]);
  assert.equal(spend().runMicros, 31n);
  assert.equal(spend().dayMicros, 31n);
  assert.equal(spend().monthMicros, 31n);
  assert.deepEqual(spend().pending, []);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(f.calls.length, 3);
  await close();
  const storage = await openNodeSqliteStorage(join(f.directory, parent.turn + ".sqlite"));
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry(), readOnly: true }, context);
  try {
    const tasks = await storage.scanTasks({ conversationId: ROOT_CONVERSATION_ID, background: true }, 10, undefined, context);
    assert.equal(tasks.items.length, 2);
    for (const task of tasks.items) {
      assert.equal(task.kind, "home.background");
      assert.equal(task.abandonOnRestart, true);
      assert.equal(task.state.status, "terminal");
      const children = await storage.scanConversations({ ownerTaskId: task.id }, 10, undefined, context);
      assert.equal(children.items.length, 1);
      const child = children.items[0]!;
      assert.deepEqual(child.owner, { conversationId: ROOT_CONVERSATION_ID, taskId: task.id });
      const conversation = await harness.conversation(child.id, context);
      assert.deepEqual((await conversation!.agent(context)).tools, []);
    }
    assert.deepEqual(tasks.items.map(task => task.state.status === "terminal" && task.state.outcome.status).sort(),
      ["aborted", "completed"]);
    const submissions = await storage.scanSubmissions({ conversationId: ROOT_CONVERSATION_ID }, 10, undefined, context);
    assert.equal(submissions.items.length, 1);
    assert.equal(submissions.items[0]?.status, "unanswered");
  } finally {
    await harness.close(context);
  }
});

for (const bound of ["day", "month", "parent"]) {
  test("foreground and two children compete for one reservation under the " + bound + " cap", { timeout }, async t => {
    const f = fixture(t, bound === "parent" ? 40 : 300);
    if (bound === "day") f.limits.dayMicros = 40;
    if (bound === "month") f.limits.monthMicros = 40;
    const { background, submit, wait, spend } = await f.open();
    const chat = f.hold("Hello");
    const foreground = background.foreground(parent, "Hello", 40);
    await chat.started;
    const a = submit("first");
    const b = submit("second");
    assert.equal((await wait(a)).status, "blocked");
    assert.equal((await wait(b)).status, "blocked");
    assert.equal(f.calls.length, 1);
    assert.equal(spend().pending.length, 1);
    assert.equal(spend().pending[0]?.attemptId, f.calls[0]?.attemptId);
    assert.equal(spend().runMicros, 40n);
    chat.resolve(answer);
    assert.equal(await foreground, "done");
    assert.equal(spend().runMicros, 15n);
    assert.equal((await wait(submit("later"))).status, "blocked");
    assert.equal(f.calls.length, 1);
    assert.deepEqual(spend().pending, []);
    assert.equal(spend().dayMicros, 15n);
    assert.equal(spend().monthMicros, 15n);
  });
}

test("stopping during admission and withdrawing a role do not dispatch", { timeout }, async t => {
  const f = fixture(t);
  const { background, submit, wait, spend } = await f.open();
  const immediate = submit("immediate");
  assert.equal(await background.stop(parent, immediate), true);
  assert.equal((await wait(immediate)).reason, "cancelled");
  const revoked = submit("revoked");
  f.choices.delete("revoked");
  assert.equal((await wait(revoked)).reason, "withdrawn");
  const expired = submit("expired");
  f.clock.at += 60_000;
  assert.equal((await wait(expired)).reason, "withdrawn");
  assert.deepEqual(f.calls, []);
  assert.equal(spend().runMicros, 0n);
  assert.deepEqual(spend().pending, []);
});

test("a stop observed with the hold in hand releases it before dispatch", { timeout }, async t => {
  const f = fixture(t);
  const { background, submit, wait, spend, budget } = await f.open();
  const id = submit("held");
  let stopping: Promise<boolean> | undefined;
  f.authority.grant = key => {
    if (!stopping && spend().pending[0]?.status === "held") stopping = background.stop(parent, id);
    return f.grants.get(key);
  };
  const stopped = await wait(id);
  assert.equal(await stopping, true);
  assert.equal(stopped.reason, "cancelled");
  assert.equal(budget.inspect(parent.principal, stopped.attemptId!)?.status, "released");
  assert.equal(spend().runMicros, 0n);
  assert.deepEqual(spend().pending, []);
  assert.deepEqual(f.calls, []);
});

for (const failure of ["withdrawn", "throw"]) {
  test("a " + failure + " grant after budget dispatch cannot charge for an unsent call", { timeout }, async t => {
    const f = fixture(t, 40);
    const { submit, spend, wait, budget } = await f.open();
    let interrupted = false;
    f.authority.grant = key => {
      if (!interrupted && spend().pending[0]?.status === "dispatched") {
        interrupted = true;
        if (failure === "throw") throw new Error("Authority unavailable");
        return;
      }
      return f.grants.get(key);
    };
    const result = await wait(submit("first"));
    assert.equal(interrupted, true);
    assert.deepEqual(f.calls, []);
    assert.equal(result.report, null);
    assert.equal(result.actualMicros, 0);
    assert.equal(budget.inspect(parent.principal, result.attemptId!)?.status, "settled");
    assert.equal(spend().runMicros, 0n);
    assert.deepEqual(spend().pending, []);
    assert.equal((await wait(submit("fresh"))).status, "done");
    assert.equal(spend().dayMicros, 8n);
  });
}

test("a failure inside the adapter keeps the dispatched amount unresolved", { timeout }, async t => {
  const f = fixture(t);
  const { submit, spend, wait } = await f.open();
  f.replies.set("Check first", () => { throw new Error("Receipt lost"); });
  const result = await wait(submit("first"));
  assert.equal(result.status, "unresolved");
  assert.equal(result.actualMicros, null);
  assert.equal(spend().pending[0]?.reason, "missing");
  assert.equal(spend().runMicros, 40n);
  assert.equal(f.calls.length, 1);
});

test("the foreground cannot displace a child that reserved the last allowance", { timeout }, async t => {
  const f = fixture(t, 40);
  const { background, submit, wait, spend } = await f.open();
  const held = f.hold("Check first");
  const first = submit("first");
  await held.started;
  assert.equal(await background.foreground(parent, "Hello", 40), "blocked");
  assert.equal((await wait(submit("second"))).status, "blocked");
  assert.equal(spend().pending.length, 1);
  assert.equal(spend().pending[0]?.purpose, "background." + first);
  assert.equal(f.calls.length, 1);
  held.resolve(report);
  assert.equal((await wait(first)).status, "done");
  assert.equal(spend().runMicros, 8n);
  assert.equal(spend().dayMicros, 8n);
  assert.deepEqual(spend().pending, []);
});

for (const phase of ["held", "dispatched"]) {
  test("cold recovery at the " + phase + " boundary never replays a child", { timeout }, async t => {
    const f = fixture(t, 40);
    const first = await f.open();
    const snapshot = mkdtempSync(join(root, "admission-"));
    const id = first.submit("first");
    let attemptId: string | undefined;
    f.authority.grant = key => {
      const pending = first.spend().pending[0];
      if (!attemptId && pending?.status === phase) {
        attemptId = pending.attemptId;
        first.db.prepare("VACUUM INTO ?").run(join(snapshot, "core.sqlite"));
        f.grants.clear();
      }
      return f.grants.get(key);
    };
    assert.equal((await first.wait(id)).reason, "withdrawn");
    assert.ok(attemptId);
    assert.deepEqual(f.calls, []);
    await first.close();
    f.authority.grant = key => f.grants.get(key);
    const next = await f.open(snapshot);
    const restored = await next.wait(next.submit("first"));
    assert.equal(restored.id, id);
    assert.equal(restored.reason, "restart");
    assert.equal(restored.attemptId, attemptId);
    assert.equal(restored.report, null);
    assert.deepEqual(f.calls, []);
    if (phase === "held") {
      assert.equal(restored.status, "stopped");
      assert.equal(restored.actualMicros, 0);
      assert.deepEqual(next.spend().pending, []);
      assert.equal(next.spend().runMicros, 0n);
      assert.equal((await next.wait(next.submit("fresh"))).status, "done");
      assert.equal(next.spend().dayMicros, 8n);
    } else {
      assert.equal(restored.status, "uncertain");
      assert.equal(restored.actualMicros, null);
      assert.equal(next.spend().pending[0]?.reason, "dispatched at restart");
      assert.equal(next.spend().runMicros, 40n);
      assert.equal((await next.wait(next.submit("fresh"))).status, "blocked");
      assert.deepEqual(f.calls, []);
    }
  });
}

test("a pinned conflicting primary and a nested parent cannot authorize delegation", { timeout }, async t => {
  const f = fixture(t);
  const { models, db, budget, submit, wait } = await f.open();
  const id = submit("first");
  assert.equal((await wait(id)).status, "done");
  await assert.rejects(Background.open({
    db, budget, models, parent: { ...parent, turn: id }, directory: f.directory, runCapMicros: 200,
    choice: () => primary, current: () => true, grant: key => f.grants.get(key),
    now: () => new Date(f.clock.at), invoke: async () => report,
  }), /child cannot delegate/);
  const conflict = models.propose(parent, specialist, f.clock.at + 60_000);
  assert.equal(models.ownerDecision(conflict, "accept"), true);
  assert.throws(() => submit("denied"), /denied/);
  assert.equal(f.calls.length, 1);
});

test("a revoked grant or caller cannot publish the held response", { timeout }, async t => {
  const f = fixture(t);
  const { submit, wait, list, spend } = await f.open();
  const hold = f.hold("Check late");
  const id = submit("late");
  await hold.started;
  f.grants.delete("late");
  hold.resolve(report);
  const stopped = await wait(id);
  assert.equal(stopped.reason, "withdrawn");
  assert.equal(stopped.report, null);
  assert.equal(stopped.actualMicros, 8);
  assert.equal(spend().runMicros, 8n);
  f.clock.current = false;
  assert.throws(list);
});

test("only the scoped primary can submit, inspect or stop and only a strict report is data", { timeout }, async t => {
  const f = fixture(t);
  const { background, list, wait, spend } = await f.open();
  const input = f.approved("first");
  const id = background.submit(parent, input);
  for (const change of [
    { principal: "another" }, { bot: "guide" }, { turn: "b2c3d4" }, { conversation: "other" }, { role: "specialist" as const },
  ]) {
    const other = { ...parent, ...change };
    assert.throws(() => background.submit(other, input));
    assert.throws(() => background.list(other));
    await assert.rejects(background.stop(other, id));
    await assert.rejects(background.wait(other, id));
    await assert.rejects(background.interrupt(other));
    await assert.rejects(background.foreground(other, "Hello", 20));
    assert.throws(() => background.submit(parent, { ...input, parent: other }));
  }
  for (const change of [
    { tools: ["Agent"] }, { actor: "nested" }, { bot: "guide" }, { reply: true }, { brief: "Different" }, { model: "other" },
  ]) {
    assert.throws(() => background.submit(parent, { ...input, ...change }));
  }
  assert.equal((await wait(id)).status, "done");
  for (const [index, result] of [
    { kind: "message", text: "Deliver" }, { kind: "report", text: "Text", tool: "Agent" },
    { kind: "ask", bot: "guide" }, { kind: "write", input: "tool" },
  ].entries()) {
    const grant = f.approved("denied-" + index);
    f.replies.set(grant.brief, async () => ({ result, micros: 3 }));
    const rejected = await wait(background.submit(parent, grant));
    assert.equal(rejected.status, "blocked");
    assert.equal(rejected.report, null);
  }
  assert.equal(list().filter(row => row.report).length, 1);
  assert.equal(f.calls.length, 5);
  assert.equal(spend().runMicros, 20n);
});

for (const micros of [8, 41]) {
  test("shutdown preserves a shared receipt of " + micros + " and fences the still pending child", { timeout }, async t => {
    const f = fixture(t);
    const { background, submit, budget, spend, close } = await f.open();
    const stopped = f.hold("Check first");
    const pending = f.hold("Check second");
    const id = submit("first");
    await stopped.started;
    submit("second");
    const signal = await pending.started;
    assert.equal(await background.stop(parent, id), true);
    const charge = spend().pending.find(item => item.purpose === "background." + id);
    assert.ok(charge);
    assert.equal(budget.settle(charge, micros), micros === 8 ? "settled" : "unresolved");
    const confirmed = budget.inspect(parent.principal, charge.attemptId);
    try {
      await background.close();
    } finally {
      stopped.resolve(report);
      pending.resolve(report);
    }
    assert.equal(signal.aborted, true);
    assert.deepEqual(budget.inspect(parent.principal, charge.attemptId), confirmed);
    assert.equal(spend().pending.length, micros === 8 ? 1 : 2);
    assert.equal(spend().runMicros, BigInt(micros + 40));
    await close();
    const next = await f.open();
    assert.deepEqual(next.list().map(row => row.reason), ["cancelled", "shutdown"]);
    assert.deepEqual(next.list().map(row => row.report), [null, null]);
    assert.deepEqual(next.budget.inspect(parent.principal, charge.attemptId), confirmed);
    assert.equal(next.spend().dayMicros, BigInt(micros + 40));
  });
}

test("a conflicting adapter receipt cannot replace a confirmed charge or publish a report", { timeout }, async t => {
  const f = fixture(t);
  const { submit, wait, background, budget, spend } = await f.open();
  const hold = f.hold("Check first");
  const id = submit("first");
  await hold.started;
  assert.equal(budget.settle(spend().pending[0]!, 9), "settled");
  hold.resolve(report);
  const result = await wait(id);
  assert.equal(result.report, null);
  assert.equal(result.actualMicros, 9);
  await background.close();
  assert.equal(spend().runMicros, 9n);
  assert.deepEqual(spend().pending, []);
});

test("a shutdown ledger failure still aborts the Pi conversation and reaches the caller", { timeout }, async t => {
  const f = fixture(t);
  const { background, db, submit } = await f.open();
  const hold = f.hold("Check first");
  submit("first");
  const signal = await hold.started;
  db.exec(`CREATE TEMP TRIGGER fail_settlement BEFORE UPDATE ON budget_attempts
    WHEN NEW.status = 'unresolved' BEGIN SELECT RAISE(ABORT, 'Ledger unavailable'); END`);
  try {
    await assert.rejects(background.close(), /Ledger unavailable/);
    assert.equal(signal.aborted, true);
  } finally {
    hold.resolve(report);
  }
});

test("shutdown fences waiting and dispatched work, leaving missing charges unresolved on cold reopen", { timeout }, async t => {
  const f = fixture(t);
  const first = await f.open();
  const hold = f.hold("Check first");
  const also = f.hold("Check second");
  const a = first.submit("first");
  const b = first.submit("second");
  const c = first.submit("third");
  const signals = await Promise.all([hold.started, also.started]);
  await first.close();
  assert.ok(signals.every(signal => signal.aborted));
  assert.throws(first.list);
  const next = await f.open();
  hold.resolve(report);
  also.resolve(report);
  assert.deepEqual(next.list().map(row => row.id), [a, b, c]);
  assert.deepEqual(next.list().map(row => row.reason), ["shutdown", "shutdown", "shutdown"]);
  assert.deepEqual(next.list().map(row => row.actualMicros), [null, null, null]);
  assert.deepEqual(next.list().map(row => row.report), [null, null, null]);
  assert.equal(next.spend().runMicros, 80n);
  assert.deepEqual(next.spend().pending.map(charge => charge.status), ["unresolved", "unresolved"]);
  assert.equal((await next.wait(next.submit("first"))).status, "stopped");
  assert.equal((await next.wait(next.submit("later"))).status, "blocked");
  assert.equal(f.calls.length, 2);
});

test("cold recovery retains settled identities and fences interrupted and queued children without replay", { timeout }, async t => {
  const f = fixture(t);
  const first = await f.open();
  const complete = first.submit("complete");
  const saved = await first.wait(complete);
  const hold = f.hold("Check first");
  const also = f.hold("Check second");
  const a = first.submit("first");
  const b = first.submit("second");
  const c = first.submit("third");
  await Promise.all([hold.started, also.started]);
  const snapshot = mkdtempSync(join(root, "cold-"));
  first.db.prepare("VACUUM INTO ?").run(join(snapshot, "core.sqlite"));
  const file = parent.turn + ".sqlite";
  const live = new DatabaseSync(join(f.directory, file), { readOnly: true });
  try {
    await backup(live, join(snapshot, file));
  } finally {
    live.close();
  }
  await first.close();
  const next = await f.open(snapshot);
  assert.deepEqual(next.list().map(row => row.id), [complete, a, b, c]);
  assert.deepEqual(next.list().map(row => row.status), ["done", "uncertain", "uncertain", "stopped"]);
  assert.deepEqual(next.list().map(row => row.reason), [null, "restart", "restart", "restart"]);
  assert.deepEqual(await next.wait(next.submit("complete")), saved);
  assert.equal(next.submit("first"), a);
  assert.equal(next.submit("third"), c);
  assert.equal(next.spend().runMicros, 88n);
  assert.equal(next.spend().pending.length, 2);
  assert.equal(next.spend().pending[0]?.reason, "dispatched at restart");
  assert.equal(f.calls.length, 3);
});

for (const micros of [null, 41]) {
  test("unconfirmed usage " + micros + " is never published or silently released", { timeout }, async t => {
    const f = fixture(t);
    f.replies.set("Check first", async () => ({ ...report, micros }));
    const first = await f.open();
    const id = first.submit("first");
    assert.equal((await first.wait(id)).status, "unresolved");
    assert.equal(first.list()[0]?.report, null);
    assert.equal(first.spend().pending[0]?.actualMicros, micros);
    await first.close();
    const next = await f.open();
    assert.equal((await next.wait(next.submit("first"))).status, "unresolved");
    assert.equal((await next.wait(next.submit("second"))).status, "blocked");
    assert.equal(next.spend().dayMicros, BigInt(micros ?? 40));
    assert.equal(f.calls.length, 1);
  });
}
