import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";

import type { Event } from "../../api/schema.ts";
import { Budget } from "../budget/index.ts";
import { Journal } from "../journal/index.ts";
import { openCore, type CoreOptions } from "./core.ts";
import { openHistory } from "./history.ts";
import { Transcript } from "./transcript.ts";

const model = "gpt-6.3-astra";
const prompt = { type: "message.send", clientId: "fresh", text: "What changed?" } as const;
const at = "2026-12-26T04:25:00.000Z";
const key = "synthetic-key";
const earlier = [
  { direction: "in", id: "earlier", text: "记住这个名字", clientId: "old" },
  { direction: "out", id: "answered", text: "我们叫它落日" },
].map((data, index) => ({
  id: index + 1, at, type: "message.created", data: { at, channel: "app", files: [], ...data },
}));

function response(answer = "Saved reply", input = 100, output = 5) {
  const item = {
    type: "message", id: "msg_2", role: "assistant", phase: "final_answer", status: "completed",
    content: [{ type: "output_text", text: answer }],
  };
  const usage = {
    input_tokens: input, output_tokens: output, total_tokens: input + output, input_tokens_details: { cached_tokens: 0 },
  };
  const events = [
    { type: "response.output_item.done", item, output_index: 0 },
    { type: "response.completed", response: {
      id: "resp_1", model, service_tier: "default", status: "completed", output: [item], usage,
    } },
  ];
  const body = events.map(value => "data: " + JSON.stringify(value) + "\n\n").join("");
  return new Response(body + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function data(t: TestContext) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "home-core-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "events.jsonl");
  const contents = earlier.map(event => JSON.stringify(event) + "\n").join("");
  fs.writeFileSync(file, contents, { mode: 0o600 });
  const digest = createHash("sha256").update(contents).digest("hex");
  const requests: string[] = [];
  const options: CoreOptions = {
    directory, snapshot: "a".repeat(64), history: openHistory(file, digest), apiKey: key,
    eligible: () => new Set(["k7m2qa"]),
    bots: new Map(), authorize: id => id === "phone" || id === "mac",
    reserved: () => false, profile: () => ({ model, instructions: "Test", runCapMicros: 1_000_000 }),
    policy: {
      now: () => new Date(at),
      limits: () => ({ timeZone: "UTC", dayMicros: 2_000_000, monthMicros: 5_000_000 }),
    },
    async transport(request) {
      requests.push(await request.text());
      return response();
    },
  };
  return { options, file, contents, requests };
}

type Core = ReturnType<typeof openCore>;

test("a failed first turn cannot extend the imported session past its idle limit, even across restarts", t => {
  const { options } = data(t);
  const file = join(options.directory, "journal.sqlite");
  const db = new DatabaseSync(file);
  const journal = new Journal(db);
  const first = journal.admit("owner", prompt);
  assert.equal(first.status, "accepted");
  journal.claim("owner", first.receipt.runId);
  journal.settle("owner", first.receipt.runId, "failed", "No answer");
  db.prepare("UPDATE journal_events SET at = ?").run(at);
  const second = journal.admit("owner", { ...prompt, clientId: "next" });
  assert.equal(second.status, "accepted");
  const later = "2026-12-27T04:25:00.000Z";
  db.prepare("UPDATE journal_events SET at = ? WHERE runId = ?").run(later, second.receipt.runId);
  db.close();
  for (let i = 0; i < 2; i++) {
    const connection = new DatabaseSync(file);
    const stream = new Transcript(connection, new Journal(connection), new Budget(connection, options.policy));
    assert.deepEqual(stream.recent("alfred", 1), { start: undefined, messages: [] });
    connection.close();
  }
});

async function settle(core: Core) {
  for (let index = 0; index < 500; index++) {
    await setTimeout(10);
    if (!core.runs().some(entry => ["queued", "running"].includes(entry.run.status))) return;
  }
  assert.fail("Reply did not settle");
}

test("a dropped acknowledgement on a new writer resumes after the old prefix with one charge", async t => {
  const { options, requests, file, contents } = data(t);
  const core = openCore(options, true);
  assert.throws(() => openCore(options), /locked/);
  assert.throws(() => openCore(options, true), /EEXIST/);
  const { admit, events } = core;
  const deliveries: Event[] = [];
  events.subscribe(event => { if ("id" in event) deliveries.push(event); });
  const old = { ...prompt, clientId: "old", text: "记住这个名字" };
  assert.equal(await admit(old, "phone"), "duplicate");
  assert.equal(await admit({ ...old, text: "not this" }, "phone"), "conflict");
  assert.equal(await admit(prompt, "revoked"), "unsupported");
  assert.equal(await admit(prompt, "phone"), "accepted");
  assert.equal(await admit(prompt, "mac"), "duplicate");
  assert.equal(await admit({ ...prompt, text: "different" }, "mac"), "conflict");
  await settle(core);
  assert.equal(requests.length, 1);
  const input = JSON.parse(requests[0]!).input;
  assert.deepEqual(input.map((part: { content: string }) => part.content),
    ["Test", "What changed?"]);
  assert.deepEqual(events.readSince(0, 2), earlier);
  assert.deepEqual(deliveries.map(event => event.id), [3, 4, 5, 6]);
  assert.deepEqual(deliveries, events.readSince(2));
  const complete = events.readSince(0);
  assert.equal(core.runs()[0]?.run.status, "done");
  assert.equal(core.runs()[0]?.run.costUsd, 0.001);
  assert.equal(core.spend().settledTodayMicros, 1000n);
  await core.close();
  assert.throws(() => openCore({ ...options, snapshot: "b".repeat(64) }), /identity/);
  const resumed = openCore(options);
  t.after(() => resumed.close());
  assert.deepEqual(resumed.events.readSince(0), complete);
  assert.equal(await resumed.admit(prompt, "phone"), "duplicate");
  assert.equal(requests.length, 1);
  assert.equal(await resumed.admit({ ...prompt, clientId: "more", text: "Continue" }, "mac"), "accepted");
  await settle(resumed);
  assert.equal(requests.length, 2);
  assert.match(requests[1]!, /Saved reply/);
  assert.equal(resumed.spend().settledMonthMicros, 2000n);
  assert.equal(fs.readFileSync(file, "utf8"), contents);
});

test("a revoked submitting device cannot publish the answer received after dispatch", async t => {
  const { options } = data(t);
  options.transport = async () => {
    options.authorize = id => id === "mac";
    return response("Reply after revocation");
  };
  const core = openCore(options, true);
  t.after(() => core.close());
  assert.equal(await core.admit(prompt, "phone"), "accepted");
  await settle(core);
  assert.equal(core.runs()[0]!.run.status, "stopped");
  assert.doesNotMatch(JSON.stringify(core.events.readSince(2)), /Reply after revocation/);
  assert.equal(core.spend().settledMonthMicros, 1000n);
});

test("a deliberate stop, duplicate and restart do not repeat a request with missing usage", async t => {
  const { options } = data(t);
  let calls = 0;
  const started = Promise.withResolvers<void>();
  options.transport = async request => {
    calls++;
    started.resolve();
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(new Error("lost")), { once: true });
    });
  };
  const core = openCore(options, true);
  assert.equal(await core.admit(prompt, "phone"), "accepted");
  await started.promise;
  const stop = { ...prompt, clientId: "stop", text: "/stop" };
  assert.equal(await core.admit(stop, "mac"), "accepted");
  assert.equal(await core.admit(stop, "mac"), "duplicate");
  await settle(core);
  assert.equal(core.runs()[0]?.run.status, "stopped");
  assert.throws(() => core.spend(), /Unresolved/);
  const seen = core.events.readSince(2);
  await core.close();
  const next = openCore(options);
  t.after(() => next.close());
  assert.deepEqual(next.events.readSince(2), seen);
  assert.equal(await next.admit(prompt, "phone"), "duplicate");
  assert.equal(await next.admit({ ...prompt, clientId: "later" }, "phone"), "accepted");
  await settle(next);
  assert.match(next.runs().at(-1)!.run.error!, /费用尚未确认/);
  assert.equal(calls, 1);
});

for (const [limit, input, output] of [["input", 10_000, 5], ["output", 100, 4097]] as const) {
  test("an inconsistent " + limit + " count below the currency bound keeps the hold across restart", async t => {
    const { options } = data(t);
    let calls = 0;
    options.transport = async () => {
      calls++;
      return response("Unverified answer", input, output);
    };
    const core = openCore(options, true);
    assert.equal(core.admit(prompt, "phone"), "accepted");
    await settle(core);
    const { run } = core.runs()[0]!;
    assert.equal(run.status, "failed");
    assert.throws(() => core.spend(), /Unresolved/);
    assert.ok(run.costUsd * 1_000_000 > input * 8 + output * 40);
    assert.doesNotMatch(JSON.stringify(core.events.readSince(0)), /Unverified answer/);
    await core.close();
    const reopened = openCore(options);
    t.after(() => reopened.close());
    assert.throws(() => reopened.spend(), /Unresolved/);
    assert.deepEqual(reopened.runs()[0]?.run, run);
    assert.equal(reopened.admit({ ...prompt, clientId: "again" }, "mac"), "accepted");
    await settle(reopened);
    assert.match(reopened.runs().at(-1)!.run.error!, /费用尚未确认/);
    assert.equal(calls, 1);
  });
}

test("an interrupted admission is closed on reopen without model work", async t => {
  const { options, requests } = data(t);
  await openCore(options, true).close();
  const db = new DatabaseSync(join(options.directory, "core.sqlite"));
  const journal = new Journal(db);
  const one = journal.admit("owner", prompt);
  assert.equal(one.status, "accepted");
  journal.claim("owner", one.receipt.runId);
  journal.admit("owner", { ...prompt, clientId: "queued" });
  db.close();
  const core = openCore(options);
  t.after(() => core.close());
  assert.deepEqual(core.runs().map(entry => entry.run.status), ["failed", "stopped"]);
  assert.equal(await core.admit(prompt, "phone"), "duplicate");
  assert.deepEqual(requests, []);
});

test("the run cap, inherited day and month limits all apply to the first request", async t => {
  for (const limit of ["run", "day", "month"]) {
    const { options, requests } = data(t);
    const cap = (name: string) => name === limit ? 500 : 2_000_000;
    options.profile = () => ({ model, instructions: "Test", runCapMicros: cap("run") });
    options.policy.limits = () => ({ timeZone: "UTC", dayMicros: cap("day"), monthMicros: cap("month") });
    const core = openCore(options, true);
    assert.equal(await core.admit(prompt, "phone"), "accepted");
    await settle(core);
    assert.match(core.runs()[0]!.run.error!, /额度不足/);
    assert.equal(requests.length, 0);
    await core.close();
  }
});

test("revocation between admission and provider dispatch releases the entire reservation", async t => {
  const { options, requests } = data(t);
  const core = openCore(options, true);
  t.after(() => core.close());
  const admitted = core.admit(prompt, "phone");
  options.authorize = id => id === "mac";
  assert.equal(await admitted, "accepted");
  await settle(core);
  assert.equal(core.runs()[0]!.run.status, "stopped");
  assert.equal(core.spend().settledTodayMicros, 0n);
  assert.deepEqual(requests, []);
  assert.equal(await core.admit({ ...prompt, clientId: "next" }, "mac"), "accepted");
  await settle(core);
  assert.equal(requests.length, 1);
  assert.equal(core.spend().settledTodayMicros, 1000n);
});

test("an interruption after durable admission stops the writer until the gap has been recovered", async t => {
  const { options, requests } = data(t);
  await openCore(options, true).close();
  const db = new DatabaseSync(join(options.directory, "core.sqlite"));
  db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  db.close();
  const core = openCore(options);
  assert.throws(() => core.admit(prompt, "phone"), /interrupted/);
  assert.equal(core.healthy(), false);
  assert.equal(await core.admit({ ...prompt, clientId: "blocked" }, "mac"), "unsupported");
  await core.close();
  const recovered = openCore(options);
  t.after(() => recovered.close());
  assert.equal(await recovered.admit(prompt, "mac"), "duplicate");
  assert.deepEqual(recovered.runs().map(row => row.run.status), ["stopped"]);
  assert.equal(requests.length, 0);
});

test("process loss after dispatch preserves the accepted input and the unreconciled charge", async t => {
  const { options, requests } = data(t);
  const path = join(import.meta.dirname, "fixtures", "dispatch-loss.ts");
  const child = spawnSync(process.execPath, [path, options.directory], { timeout: 15_000, encoding: "utf8" });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal(fs.readFileSync(join(options.directory, "attempt"), "utf8"), "sent");
  const core = openCore(options);
  assert.equal(await core.admit(prompt, "mac"), "duplicate");
  const running = core.runs();
  assert.equal(running.length, 1);
  assert.equal(running[0]?.run.status, "failed");
  assert.ok(running[0]!.run.costUsd > 0);
  assert.throws(() => core.spend(), /Unresolved/);
  const initial = core.events.readSince(0);
  await core.close();
  const fresh = openCore(options);
  t.after(() => fresh.close());
  assert.deepEqual(fresh.events.readSince(0), initial);
  assert.deepEqual(fresh.runs(), running);
  assert.equal(await fresh.admit({ ...prompt, clientId: "later" }, "phone"), "accepted");
  await settle(fresh);
  assert.match(fresh.runs()[1]!.run.error!, /费用尚未确认/);
  assert.equal(requests.length, 0);
});

test("a long reply keeps all bubbles in order and supplies one complete answer to the next turn", async t => {
  const { options, requests } = data(t);
  options.transport = async request => {
    requests.push(await request.text());
    return response("First\n<!-- split -->\nSecond");
  };
  const core = openCore(options, true);
  assert.equal(await core.admit(prompt, "phone"), "accepted");
  await settle(core);
  const emitted = core.events.readSince(2);
  assert.deepEqual(emitted.filter(event => event.type === "message.created").map(event => event.data.text),
    ["What changed?", "First", "Second"]);
  await core.close();
  const reopened = openCore(options);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.events.readSince(2), emitted);
  assert.equal(await reopened.admit({ ...prompt, clientId: "again" }, "phone"), "accepted");
  await settle(reopened);
  const next = JSON.parse(requests[1]!);
  assert.deepEqual(next.input[2], { role: "assistant", content: "First\n\nSecond" });
});
