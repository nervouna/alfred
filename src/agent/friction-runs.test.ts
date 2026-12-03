// Readings for friction on a fake channel and a fake model, with a ledger and an event log of their own: no model is
// called, nothing is sent anywhere. All conversations are invented; the planted strings stand for the owner's private text.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

import type { Options, query } from "@anthropic-ai/claude-agent-sdk";

import type { Outbound } from "../channels.ts";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-runs-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
  ALFRED_DAILY_BUDGET_USD: "5",
  // Every line the code writes is kept, so a grep for text finds it wherever it is.
  ALFRED_LOG: "debug",
});

const { createAgentHandler } = await import("./handler.ts");
const { EventLog } = await import("../events.ts");
const { FrictionStore } = await import("../friction/store.ts");
const { listRunFiles, readRunFile, RunRecorder } = await import("../runs.ts");
const { MODELS } = await import("./config.ts");
const { MemoryLock } = await import("./memory.ts");
const { MEMORY_LOCK_FILE } = await import("./memory-scan.ts");
const { localDate } = await import("../files.ts");

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => mock.restoreAll());

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(what: string, done: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

type Ended = Record<string, unknown> | undefined;
type Turn = (prompt: string, options: Options, signal: AbortSignal) => Promise<Ended> | Ended;

/** A turn that ends when the test says so, or fails when the call is aborted, as the SDK's does. */
function held() {
  const waiting: ((ended: Ended) => void)[] = [];
  return {
    turn: (_prompt: string, _options: Options, signal: AbortSignal) =>
      new Promise<Ended>((resolve, reject) => {
        waiting.push(resolve);
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    get waiting() {
      return waiting.length;
    },
    release: (ended: Ended) => waiting.shift()?.(ended),
  };
}

/** Stands in for the SDK's query(): a string prompt is a reading, answered by `turn`. */
function fakeAgent(turn: Turn) {
  const calls: { prompt: string; options: Options }[] = [];
  const runQuery = ((params: { prompt: string; options?: Options }) => {
    const options = params.options ?? {};
    calls.push({ prompt: params.prompt, options });
    return (async function* () {
      const ended = await turn(params.prompt, options, options.abortController?.signal ?? new AbortController().signal);
      if (ended) yield { type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, total_cost_usd: 0, modelUsage: {}, ...ended };
    })();
  }) as unknown as typeof query;
  return { runQuery, calls };
}

const out: Outbound = {
  channel: "app",
  async text() {},
  async file() {
    return "file";
  },
};

let stacks = 0;
function stack() {
  const dir = path.join(tmp, `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const friction = new FrictionStore({ file: path.join(dir, "friction.json") });
  return { dir, events, friction, stateFile: path.join(dir, "agent-state.json") };
}
type Stack = ReturnType<typeof stack>;

function start(s: Stack, options: { turn?: Turn; friction?: boolean } = {}) {
  const agent = fakeAgent(options.turn ?? (() => answers([])));
  const handler = createAgentHandler({
    out,
    events: s.events,
    stateFile: s.stateFile,
    runQuery: agent.runQuery,
    ...(options.friction === false ? {} : { friction: s.friction }),
  });
  cleanups.push(() => handler.shutdown());
  const state = (): Record<string, unknown> => {
    try {
      return (JSON.parse(fs.readFileSync(s.stateFile, "utf8")) as Record<string, Record<string, unknown>>).owner ?? {};
    } catch {
      return {};
    }
  };
  /** Starts a reading and returns its run id; fails the test when it is refused or has nothing to run. */
  const read = () => {
    const reply = handler.readFriction();
    assert.ok(reply.ok, reply.ok ? "" : `${reply.status} ${reply.error}`);
    assert.ok(reply.body.runId, "a run");
    return reply.body.runId;
  };
  const ended = (id: string) => {
    const status = readRunFile(id)?.status;
    return status !== undefined && status !== "running" && status !== "queued";
  };
  return { handler, agent, state, read, ended };
}

const say = (s: Stack, direction: "in" | "out", text: string, extra: Record<string, unknown> = {}) =>
  s.events.append("message.created", { id: `m-${Math.random().toString(36).slice(2, 8)}`, channel: "app", direction, text, files: [], at: new Date().toISOString(), ...(direction === "out" ? { runId: "k7m2qa" } : {}), ...extra });

const rec = (messageId: string, quote: string, extra: Record<string, unknown> = {}) => ({ signal: "corrected", what: "你纠正了 Alfred。", wanted: null, quotes: [{ messageId, text: quote }], facts: [], sameAs: null, ...extra });
const answers = (records: unknown[], cost = 0.09): Ended => ({ structured_output: { records }, total_cost_usd: cost, modelUsage: { [MODELS.sonnet]: { costUSD: cost } } });

/** The lines the log wrote while a test ran. */
function logged() {
  const info = mock.method(console, "log", () => {});
  const warn = mock.method(console, "error", () => {});
  return () => [...info.mock.calls, ...warn.mock.calls].map((call) => String(call.arguments[0]));
}

test("a reading is a run of kind scan titled 摩擦账本 on Sonnet, ends done, stores the kept records with how far the log was read, and charges the day and the total", async () => {
  const s = stack();
  const owner = say(s, "in", "不对，我说的是周五，不是周四");
  say(s, "out", "好的，按周四订");
  const t = start(s, { turn: (prompt) => answers([rec(prompt.match(/\[owner id=(\S+)/)?.[1] ?? "?", "我说的是周五"), rec("made-up", "不存在的原话")], 0.083) });

  const runId = t.read();

  assert.deepEqual(
    [readRunFile(runId)?.kind, readRunFile(runId)?.title, readRunFile(runId)?.model],
    ["scan", "摩擦账本", MODELS.sonnet],
    "recorded like a memory scan",
  );
  await until("the run to end", () => t.ended(runId));
  const run = readRunFile(runId);
  assert.equal(run?.status, "done");
  assert.equal(run?.costUsd, 0.083);
  assert.equal(s.friction.records().length, 1, "the one with a quote that is in the owner's message");
  assert.equal(s.friction.records()[0]?.quotes[0]?.messageId, (owner?.data as { id: string }).id, "the message it names");
  assert.equal(s.friction.readTo(), s.events.lastId(), "to the last event it read");
  const state = t.state();
  assert.equal(state.totalCostUsd, 0.083);
  assert.equal(state.spendDay, localDate());
  assert.equal(state.spendDayUsd, 0.083, "it counts toward the daily cap");
  assert.equal(state.sessionId, undefined, "and does not touch the chat session");
  assert.equal(s.events.readSince(0).filter((e) => e.type === "message.created").length, 2, "nothing said to the owner");
  assert.equal(t.agent.calls.length, 1);
  assert.deepEqual(t.agent.calls[0]?.options.tools, []);
});

test("with no new owner message and no new fact there is no call and no run: readTo moves on and the reading is done", async () => {
  const s = stack();
  say(s, "out", "今天的简报好了");
  const t = start(s);
  const runsBefore = listRunFiles().length;

  const reply = t.handler.readFriction();

  assert.deepEqual(reply, { ok: true, body: {} });
  assert.equal(s.friction.readTo(), s.events.lastId());
  assert.equal(listRunFiles().length, runsBefore);
  await sleep(30);
  assert.equal(t.agent.calls.length, 0);
  assert.equal(t.state().totalCostUsd, undefined);
});

test("a second reading adds nothing and makes no call: what was read is not read again", async () => {
  const s = stack();
  const hold = say(s, "in", "不对，我说的是周五");
  assert.ok(hold);
  const t = start(s, { turn: (prompt) => answers([rec(prompt.match(/\[owner id=(\S+)/)?.[1] ?? "?", "我说的是周五")]) });
  const first = t.read();
  await until("the first run to end", () => t.ended(first));
  assert.equal(s.friction.records().length, 1);

  assert.deepEqual(t.handler.readFriction(), { ok: true, body: {} });
  assert.equal(t.agent.calls.length, 1);
  assert.equal(s.friction.records().length, 1);
});

test("a call that fails ends the run failed, charges what it cost, stores nothing and leaves readTo, so the next reading covers the same events", async () => {
  const s = stack();
  say(s, "in", "我再问一遍：三家的价格各是多少？");
  let n = 0;
  const t = start(s, {
    turn: (prompt) => {
      n++;
      return n === 1 ? { subtype: "error_max_budget_usd", errors: ["too much"], total_cost_usd: 0.3, modelUsage: {} } : answers([rec(prompt.match(/\[owner id=(\S+)/)?.[1] ?? "?", "三家的价格各是多少")]);
    },
  });
  const first = t.read();
  await until("the run to end", () => t.ended(first));
  assert.equal(readRunFile(first)?.status, "failed");
  assert.match(readRunFile(first)?.error ?? "", /error_max_budget_usd/);
  assert.equal(readRunFile(first)?.costUsd, 0.3);
  assert.equal(t.state().spendDayUsd, 0.3, "charged all the same");
  assert.deepEqual(s.friction.records(), []);
  assert.equal(s.friction.readTo(), undefined);

  const second = t.read();
  await until("the second run to end", () => t.ended(second));
  assert.equal(readRunFile(second)?.status, "done");
  assert.equal(s.friction.records().length, 1, "the same message is read again");
  assert.ok(t.agent.calls[0]?.prompt.includes("我再问一遍") && t.agent.calls[1]?.prompt.includes("我再问一遍"));
});

test("an answer that is not an answer, a call without a result, a call that throws and a ledger that cannot be written all end the run failed with readTo as it was", async () => {
  const s = stack();
  say(s, "in", "今天的天气真好");
  const turns: Turn[] = [() => ({ structured_output: { records: "x" }, total_cost_usd: 0.02 }), () => undefined, () => Promise.reject(new Error("boom")), () => answers([rec("nope", "x")], 0.01)];
  let n = 0;
  const t = start(s, { turn: (...args) => (turns[n++] ?? (() => undefined))(...args) });
  for (const [i, pattern] of [/malformed answer/, /without a result/, /^Error$/].entries()) {
    const id = t.read();
    await until(`run ${i}`, () => t.ended(id));
    assert.equal(readRunFile(id)?.status, "failed");
    assert.match(readRunFile(id)?.error ?? "", pattern);
    assert.equal(s.friction.readTo(), undefined);
  }
  mock.method(s.friction, "commit", () => {
    throw Object.assign(new Error("disk full /secret/path"), { code: "ENOSPC" });
  });
  const id = t.read();
  await until("the last run", () => t.ended(id));
  assert.equal(readRunFile(id)?.status, "failed");
  assert.equal(readRunFile(id)?.error, "Error ENOSPC");
  assert.equal(s.friction.readTo(), undefined);
});

test("refusals: no ledger is 503, a shutdown and a reached cap are 409, a reading that runs is 409; a refusal records nothing", async () => {
  const none = stack();
  assert.deepEqual(start(none, { friction: false }).handler.readFriction(), { ok: false, status: 503, error: "the friction ledger is not available" });

  const capped = stack();
  fs.mkdirSync(path.dirname(capped.stateFile), { recursive: true });
  fs.writeFileSync(capped.stateFile, JSON.stringify({ owner: { model: "sonnet", sessionCostUsd: 0, totalCostUsd: 5, spendDay: localDate(), spendDayUsd: 5 } }));
  say(capped, "in", "有话要说");
  const c = start(capped);
  const scans = () => listRunFiles().filter((r) => r.kind === "scan").length;
  const scansBefore = scans();
  assert.deepEqual(c.handler.readFriction(), { ok: false, status: 409, error: "today's spend cap is reached" });

  const s = stack();
  say(s, "in", "又一句话");
  const hold = held();
  const t = start(s, { turn: hold.turn });
  const first = t.read();
  await until("the call", () => hold.waiting === 1);
  const runningScans = scans();
  assert.deepEqual(t.handler.readFriction(), { ok: false, status: 409, error: "friction is being read" });
  assert.equal(scans(), runningScans);
  hold.release(answers([]));
  await until("the run to end", () => t.ended(first));
  say(s, "in", "第二句新话");
  assert.ok(t.handler.readFriction().ok, "a new one starts once it is over");

  const closing = stack();
  say(closing, "in", "关门前一句");
  const k = start(closing);
  await k.handler.shutdown();
  assert.deepEqual(k.handler.readFriction(), { ok: false, status: 409, error: "Alfred is shutting down" });
  assert.equal(scans(), runningScans + 1, "only the readings that started, none of the refused ones");
  assert.equal(capped.friction.readTo(), undefined, "a refusal moves nothing");
  assert.equal(closing.friction.readTo(), undefined);
  assert.equal(c.agent.calls.length + k.agent.calls.length, 0);
});

test("a shutdown aborts a live reading: it ends lost, nothing is stored, readTo stays, and the owner is not told", async () => {
  const s = stack();
  say(s, "in", "停之前的一句话");
  const hold = held();
  const lines = logged();
  const t = start(s, { turn: hold.turn });
  const runId = t.read();
  await until("the call", () => hold.waiting === 1);
  const signal = t.agent.calls[0]?.options.abortController?.signal;
  assert.equal(signal?.aborted, false);

  await t.handler.shutdown();

  assert.equal(signal?.aborted, true);
  await until("the run to end", () => t.ended(runId));
  assert.equal(readRunFile(runId)?.status, "lost");
  assert.match(readRunFile(runId)?.error ?? "", /重启/);
  assert.deepEqual(s.friction.records(), []);
  assert.equal(s.friction.readTo(), undefined);
  assert.equal(t.state().lostRuns, undefined, "a lost reading is not named, as a memory scan is not");
  assert.ok(lines().some((line) => line.includes(`friction lost run=${runId}`)));
});

test("a call that answers after the shutdown began stores nothing and leaves readTo: the run is lost", async () => {
  const s = stack();
  say(s, "in", "答案来得太晚");
  let called = false;
  const t = start(s, {
    turn: async (prompt) => {
      called = true;
      await sleep(100);
      return answers([rec(prompt.match(/\[owner id=(\S+)/)?.[1] ?? "?", "答案来得太晚")], 0.06);
    },
  });
  const runId = t.read();
  await until("the call", () => called);

  await t.handler.shutdown();

  await until("the run to end", () => t.ended(runId));
  assert.equal(readRunFile(runId)?.status, "lost");
  assert.deepEqual(s.friction.records(), []);
  assert.equal(s.friction.readTo(), undefined);
});

test("a reading crashed mid-call is found lost at the next start, and the next reading covers the same events", async () => {
  const s = stack();
  say(s, "in", "崩溃前的一句话");
  const crashed = new RunRecorder({ kind: "scan", title: "摩擦账本", model: MODELS.sonnet, events: s.events });
  const t = start(s, { turn: (prompt) => answers([rec(prompt.match(/\[owner id=(\S+)/)?.[1] ?? "?", "崩溃前的一句话")]) });
  assert.equal(readRunFile(crashed.id)?.status, "lost");
  assert.equal(t.state().lostRuns, undefined);
  const id = t.read();
  await until("the run to end", () => t.ended(id));
  assert.equal(s.friction.records().length, 1);
});

test("a reading runs beside everything else and takes no lock: a scan that holds the memory lock does not stop it", async () => {
  const s = stack();
  say(s, "in", "锁着的时候也要读");
  const t = start(s, { turn: (prompt) => answers([rec(prompt.match(/\[owner id=(\S+)/)?.[1] ?? "?", "锁着的时候也要读")]) });
  const lock = new MemoryLock(MEMORY_LOCK_FILE);
  assert.ok(lock.tryAcquire("scan"));
  try {
    const id = t.read();
    await until("the run to end", () => t.ended(id));
    assert.equal(readRunFile(id)?.status, "done");
    assert.equal(lock.current()?.holder, "scan", "the lock is still the scan's");
  } finally {
    lock.release();
  }
  assert.equal(s.friction.records().length, 1);
});

test("no log line, error or run record of a reading holds text of a message, a quote or a record, whether it succeeded or failed", async () => {
  const P = {
    owner: "PLANT-OWNER-原话",
    alfred: "PLANT-ALFRED-回答",
    title: "PLANT-RUNTITLE",
    card: "PLANT-CARD-文字",
    note: "PLANT-IDEA-NOTE",
    what: "PLANT-WHAT-记录",
    quote: "PLANT-QUOTE",
    bad: "PLANT-BADENUM",
    thrown: "PLANT-THROWN",
  };
  const s = stack();
  const lines = logged();
  say(s, "in", `${P.owner} 不对，不是这样`, { id: "plant-m1" });
  say(s, "out", `${P.alfred} 我没有这个权限`);
  s.events.append("run.updated", { id: "p4p4p4", kind: "task", title: P.title, status: "failed", startedAt: new Date().toISOString(), costUsd: 0, files: [] });
  s.events.append("question.asked", { id: "q-plant", runId: "p4p4p4", questions: [{ header: "h", question: P.card, options: [{ label: "确认", description: "" }, { label: "不要", description: "" }], multiSelect: false }] });
  s.events.append("question.answered", { id: "q-plant", runId: "p4p4p4", answers: { [P.card]: "不要" } });
  s.events.append("idea.updated", { id: "ab2cd3", title: "PLANT-IDEA-TITLE", why: "w", brief: "b", kind: "once", model: "sonnet", estimateUsd: 0.2, state: "rejected", rejection: { reason: "not-interested", note: P.note }, runId: "p4p4p4", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });

  const turns: Turn[] = [
    // A success that keeps a record, drops one by a bad enum, one by a long text and one by a quote that is nowhere.
    () =>
      answers([
        rec("plant-m1", P.owner, { what: P.what }),
        rec("plant-m1", P.owner, { signal: P.bad, what: P.what }),
        rec("plant-m1", P.owner, { what: `${P.what}${"字".repeat(300)}` }),
        rec("plant-m1", `${P.quote} nowhere`, { what: P.what }),
        rec("plant-m1", P.owner, { what: P.what, sameAs: P.bad }),
      ]),
    () => ({ subtype: "success", is_error: true, result: `${P.what} ${P.owner}`, total_cost_usd: 0.04 }),
    () => ({ subtype: "error_during_execution", errors: [P.what, P.owner], total_cost_usd: 0.04 }),
    () => ({ structured_output: { records: P.what }, total_cost_usd: 0.04 }),
    () => ({ structured_output: { [P.bad]: P.what }, total_cost_usd: 0.04 }),
    () => Promise.reject(new Error(`${P.thrown} ${P.owner}`)),
  ];
  let n = 0;
  const t = start(s, { turn: (...args) => (turns[n++] ?? (() => undefined))(...args) });
  const ids: string[] = [];
  for (let i = 0; i < turns.length; i++) {
    // The first reading reads what was said; each later one needs something new to read, as a failed one leaves it unread.
    if (i > 0) say(s, "in", `${P.owner} 又一句 ${i}`);
    const id = t.read();
    ids.push(id);
    await until(`run ${i}`, () => t.ended(id));
  }
  assert.equal(readRunFile(ids[0] ?? "")?.status, "done");
  assert.equal(s.friction.records().length, 2, "the kept ones are the ledger's own and hold the text");
  assert.ok(ids.slice(1).every((id) => readRunFile(id)?.status === "failed"));

  const everything = [...lines(), ...ids.map((id) => JSON.stringify(readRunFile(id))), ...listRunFiles().filter((r) => r.kind === "scan").map((r) => JSON.stringify(r))].join("\n");
  assert.ok(everything.includes("friction kept run="), "the lines of the reading were seen");
  for (const [name, text] of Object.entries(P)) assert.ok(!everything.includes(text), `${name} (${text}) is in a log line or a run record`);
  assert.ok(!everything.includes("plant-m1") && !everything.includes("q-plant"), "nor the ids of the owner's messages and cards");
});
