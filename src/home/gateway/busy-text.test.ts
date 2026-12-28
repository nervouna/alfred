import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { GenerationTask } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { EventSchema, type Event } from "../../api/schema.ts";
import type { BusyTextTarget } from "../turn/index.ts";
import type { InputWindow, LocalRequest, LocalScript, Response, WindowReport } from "../turn/runtime.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "busy-"));
const state = mkdtempSync(join(realpathSync(tmpdir()), "summary-"));
const workspace = join(root, "workspace");
mkdirSync(workspace);
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;
after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

const { startApi } = await import("../../api/server.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { Journal } = await import("../journal/index.ts");
const { readJournalHistory } = await import("../journal/inspect.ts");
const { openRunView } = await import("../run-view/index.ts");
const { alpha, beta, messages, policy } = await import("../turn/fixtures.ts");
const { History } = await import("../turn/history.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { homeGateway } = await import("./index.ts");

const first = { type: "message.send", clientId: "first", text: "First question" } as const;
const second = { type: "message.send", clientId: "again", text: "  Follow up?\n再问一次  " } as const;
const third = { type: "message.send", clientId: "third", text: "What did we say?" } as const;
const choice = { ...alpha, disclose: ["text"] } as const;
const answer = (text: string) => ({ kind: "answer", text } as const);
const timeout = () => AbortSignal.timeout(10_000);

async function until(ready: () => boolean) {
  const signal = timeout();
  while (!ready()) await setTimeout(5, undefined, { signal });
}

function alter(directory: string, name: "commands" | "core", sql: string) {
  const db = new DatabaseSync(join(directory, name + ".sqlite"));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function fixture(t: TestContext, limit?: "run" | "day" | "month" | "window") {
  const directory = mkdtempSync(join(root, "h-"));
  const socket = join(directory, "api.sock");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const targets = new Map<string, BusyTextTarget>();
  const calls: LocalRequest[] = [];
  const reports: WindowReport[] = [];
  const one = Promise.withResolvers<Response>();
  const two = Promise.withResolvers<Response>();
  const hub = new JobHub();
  const jobs = t.mock.method(hub, "run");
  const budget = 1100;
  const runtime = piRuntime(input => {
    calls.push(input);
    if (calls.length === 1) return one.promise;
    if (calls.length === 2) return two.promise;
    return answer("Third reply");
  }, undefined, {
    ...choice, maxInputBytes: limit === "window" ? 400 : 32_000, settledTurns: [],
    observe: report => reports.push(report),
  });
  const options = {
    directory, token: owner.token, runtime, runCapMicros: limit === "run" ? budget : 20_000,
    computer: { id: "locked", hub, unlocked: () => false },
    policy: {
      ...policy, limits: () => ({
        timeZone: "UTC", dayMicros: limit === "day" ? budget : 50_000, monthMicros: limit === "month" ? budget : 100_000,
      }),
    },
  };
  const journal = new DatabaseSync(join(directory, "commands.sqlite"));
  const stored = new Journal(journal);
  const facts = () => stored.readAfter("owner", "alfred", 0);
  const sessions: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of sessions) await close();
    hub.close();
    journal.close();
    assert.equal(jobs.mock.callCount(), 0);
  });

  async function open(loseReply = false, bindings = targets) {
    const home = new TurnHome(options);
    const committed = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const gateway = homeGateway(home, choice, bindings, { busyText: true });
    const stop = await startApi({
      socket, ...gateway, pageSize: 1,
      async admit(input) {
        const result = await gateway.admit(input);
        if (loseReply && input.clientId === second.clientId && result === "accepted") {
          committed.resolve();
          await deliver.promise;
        }
        return result;
      },
    });
    const server = createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port + "/api/";
    const headers = { Authorization: "Bearer " + owner.token };
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      deliver.resolve();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await stop();
      await home.close();
    }
    sessions.push(close);
    async function post(input: object, token = owner.token, signal = timeout()) {
      const response = await fetch(url + "commands", {
        method: "POST", body: JSON.stringify(input), signal,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      });
      await response.body?.cancel();
      return response.status;
    }
    async function replay(expected: Event[]) {
      for (let after = 0; after <= expected.length; after++) {
        const response = await fetch(url + "events", {
          headers: { ...headers, "Last-Event-ID": String(after) }, signal: timeout(),
        });
        assert.equal(response.status, 200);
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let wire = "";
        try {
          while (!wire.includes("event: caught-up\n")) {
            const part = await reader.read();
            assert.equal(part.done, false);
            wire += part.value;
          }
        } finally {
          await reader.cancel();
        }
        const frames = wire.split("\n\n").filter(frame => frame.startsWith("id: "));
        assert.deepEqual(frames.map(frame => EventSchema.parse(JSON.parse(frame.split("\ndata: ")[1]!))), expected.slice(after));
      }
    }
    async function begin() {
      assert.equal(await post(first), 202);
      await until(() => calls.length === 1 || facts().at(-1)?.kind === "waiting");
      assert.equal(calls.length, 1, JSON.stringify(facts().at(-1)));
      const target = home.busyTarget?.();
      assert.ok(target, "A held first model call must expose its active Pi target");
      const { runId, position } = target;
      assert.equal(position, facts().at(-1)?.id);
      assert.deepEqual(target, { runId, position, clientId: first.clientId, attemptId: home.inspect(runId).attempts[0]!.attemptId });
      targets.set(second.clientId, target);
      return target;
    }
    return { begin, home, post, close, committed, deliver, url, headers, replay, events: gateway.events };
  }
  const file = (id: string) => join(directory, "engines", id + ".0.sqlite");
  async function inputs(id: string) {
    const storage = await openNodeSqliteStorage(file(id));
    try {
      return (await storage.scanSubmissions({}, 3, undefined, context)).items;
    } finally {
      await storage.close(context);
    }
  }
  async function generation(id: string) {
    const storage = await openNodeSqliteStorage(file(id));
    try {
      const { items } = await storage.scanTasks({}, 4, undefined, context);
      const active = items.filter(task => task.kind === GenerationTask.definition.name && task.state.status === "running");
      assert.equal(active.length, 1);
      const task = active[0]!;
      assert.partialDeepStrictEqual(task.state.checkpoint, { phase: "request", attempt: 1 });
      return task.id;
    } finally {
      await storage.close(context);
    }
  }
  function current(window: InputWindow, respond: LocalScript) {
    const runtime = piRuntime((input, signal) => {
      calls.push(input);
      return respond(input, signal);
    }, undefined, window);
    const home = new TurnHome({ ...options, runtime });
    sessions.push(() => home.close());
    return { home, ...homeGateway(home, choice, undefined, { busyText: "current" }) };
  }
  return {
    directory, journal, facts, stored, calls, one, two, devices, owner, other, open, inputs, generation, file, targets, options, reports, current,
  };
}

function dialogue(call: LocalRequest) {
  assert.deepEqual([call.provider, call.model], [choice.provider, choice.model]);
  const actual = messages(call);
  assert.deepEqual(getCurrentTools(actual), []);
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE-|signature|thinking/);
  return actual.filter(part => part.role !== "system").map(part => [
    part.role, typeof part.content === "string" ? part.content : part.content.map(item => item.text).join(""),
  ]);
}

function replies(events: Event[]) {
  return events.filter(e => e.type === "message.created").filter(e => e.data.direction === "out").map(e => e.data.text);
}

const later = { ...third, text: "再问一次🫖" };

function bytes(input: readonly unknown[]) {
  return Buffer.byteLength(JSON.stringify(input));
}

function question(text: string) {
  return { role: "user", content: text, timestamp: 0 };
}

function reply(text: string) {
  return fauxAssistantMessage(text, { timestamp: 0 });
}

async function queuedWindow(t: TestContext) {
  const f = fixture(t);
  const window: InputWindow = {
    ...choice, maxInputBytes: 32_000, settledTurns: [], observe: report => f.reports.push(report),
  };
  const g = f.current(window, () => f.calls.length === 1 ? f.one.promise : f.two.promise);
  assert.equal(await g.admit(first), "accepted");
  await until(() => f.calls.length === 1);
  const { runId } = g.home.busyTarget()!;
  assert.equal(await g.admit(second), "accepted");
  const refs = ["request.", "first.", "follow.", "answer."].map(prefix => prefix + runId);
  const system = f.calls[0]!.messages[0];
  const exchange = [question(first.text), reply("First reply"), question(second.text), reply("Second reply")];
  async function finish() {
    f.one.resolve(answer("First reply"));
    f.two.resolve(answer("Second reply"));
    assert.equal(await g.home.drive(runId), "done");
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[0]!.messages, [system, exchange[0]]);
    assert.deepEqual(f.calls[1]!.messages, [system, ...exchange.slice(0, 3)]);
    assert.deepEqual(g.home.inspect(runId).attempts.map(a => [a?.purpose, a?.status]), [
      ["initial", "settled"], ["followUp", "settled"],
    ]);
  }
  return { ...f, g, window, runId, refs, system, exchange, finish };
}

for (const limit of ["unselected", "full", "below full", "minimum", "below minimum"]) {
  test("a settled follow-up after cold reopen at the " + limit + " window", async t => {
    const f = await queuedWindow(t);
    await f.finish();
    const { g, window, runId, refs, system, exchange } = f;
    const original = g.events.readSince(0);
    const journal = f.facts();
    const attempts = g.home.inspect(runId).attempts;
    const receipts = [first, second].map(command => f.stored.lookup("owner", command));
    await g.home.close();
    renameSync(join(f.directory, "engines"), join(f.directory, "retired"));
    const full = [system, ...exchange, question(later.text)];
    const essential = [system, question(later.text)];
    assert.ok(bytes(essential) > JSON.stringify(essential).length);
    if (limit !== "unselected") window.settledTurns = [runId];
    window.maxInputBytes = bytes(full) - 1;
    if (limit === "full") window.maxInputBytes = bytes(full);
    if (limit === "minimum") window.maxInputBytes = bytes(essential);
    if (limit === "below minimum") window.maxInputBytes = bytes(essential) - 1;
    const keep = limit === "full" || limit === "unselected";
    const expected = keep ? full : essential;
    const fit = bytes(expected) <= window.maxInputBytes;
    const held = Promise.withResolvers<Response>();
    const next = f.current(window, () => held.promise);
    assert.equal(await next.admit(first), "duplicate");
    assert.equal(await next.admit(second), "duplicate");
    assert.deepEqual(next.events.readSince(0), original);
    assert.deepEqual(f.facts(), journal);
    assert.equal(f.calls.length, 2);
    assert.equal(await next.admit(later), "accepted");
    const id = f.facts().at(-1)!.runId;
    await until(() => f.calls.length === 3 || f.facts().at(-1)?.kind === "waiting");
    const current = next.home.busyTarget();
    assert.equal(current?.runId, fit ? id : undefined);
    for (const command of [second, first]) assert.equal(await next.admit(command), "duplicate");
    assert.deepEqual(next.home.busyTarget(), current);
    held.resolve(answer("Third reply"));
    assert.equal(await next.home.drive(id), fit ? "done" : "waiting");
    assert.deepEqual(f.reports.slice(2), [{
      status: fit ? "ready" : "blocked", maxInputBytes: window.maxInputBytes, inputBytes: bytes(expected),
      retained: [...(keep ? refs : []), "request." + id], omitted: keep ? [] : refs,
    }]);
    const { spend, attempts: laterAttempts, pending, operation } = next.home.inspect(id);
    assert.deepEqual(laterAttempts.map(a => a?.status), fit ? ["settled"] : []);
    assert.deepEqual(spend.pending, []);
    assert.equal(operation, undefined);
    assert.equal(f.calls.length, fit ? 3 : 2);
    if (fit) {
      assert.deepEqual(f.calls[2]!.messages, expected);
      assert.equal(spend.runMicros, BigInt(laterAttempts[0]!.actualMicros!));
    } else {
      assert.equal(pending?.text, "Essential context exceeds the input byte limit");
      assert.equal(spend.runMicros, 0n);
    }
    assert.deepEqual(f.facts().slice(0, journal.length), journal);
    assert.deepEqual(next.events.readSince(0).slice(0, original.length), original);
    assert.deepEqual(next.home.inspect(runId).attempts, attempts);
    assert.deepEqual([first, second].map(command => f.stored.lookup("owner", command)), receipts);
    t.diagnostic(`limit=${window.maxInputBytes} bytes=${bytes(expected)} attempts=${laterAttempts.length} micros=${spend.runMicros}`);
  });
}

test("an older follow-up leaves before a newer pair and remains in Core for the next request", async t => {
  const f = await queuedWindow(t);
  await f.finish();
  const { window, runId, refs, system, exchange } = f;
  await f.g.home.close();
  const next = f.current(window, () => answer("Another reply"));
  assert.equal(await next.admit(third), "accepted");
  const newer = f.facts().at(-1)!.runId;
  assert.equal(await next.home.drive(newer), "done");
  const recent = [question(third.text), reply("Another reply")];
  const reduced = [system, ...recent, question(later.text)];
  window.settledTurns = [newer, runId];
  window.maxInputBytes = bytes(reduced);
  assert.equal(await next.admit({ ...later, clientId: "fourth" }), "accepted");
  const fourth = f.facts().at(-1)!.runId;
  assert.equal(await next.home.drive(fourth), "done");
  assert.deepEqual(f.calls[3]!.messages, reduced);
  assert.deepEqual(f.reports[3], {
    status: "ready", inputBytes: bytes(reduced), maxInputBytes: bytes(reduced), omitted: refs,
    retained: ["request." + newer, "answer." + newer, "request." + fourth],
  });
  window.settledTurns = [];
  window.maxInputBytes = 32_000;
  assert.equal(await next.admit({ ...third, clientId: "fifth" }), "accepted");
  assert.equal(await next.home.drive(f.facts().at(-1)!.runId), "done");
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.calls[4]!.messages, [
    system, ...exchange, ...recent, question(later.text), reply("Another reply"), question(third.text),
  ]);
});

test("selecting a live run cannot discard its first reply or its unanswered follow-up after stop", async t => {
  const f = await queuedWindow(t);
  const { g, window, runId, refs, exchange, system } = f;
  window.settledTurns = [runId];
  window.maxInputBytes = 400;
  f.one.resolve(answer("First reply"));
  f.two.resolve(answer("Unexpected reply"));
  assert.equal(await g.home.drive(runId), "waiting");
  const retained = refs.slice(0, 3);
  const input = [system, ...exchange.slice(0, 3)];
  assert.deepEqual(f.reports[1], {
    status: "blocked", maxInputBytes: 400, inputBytes: bytes(input), retained, omitted: [],
  });
  assert.equal(g.home.inspect(runId).attempts.length, 1);
  assert.equal(await g.handler.stopRun(runId), true);
  assert.equal(await g.admit(later), "accepted");
  const id = f.facts().at(-1)!.runId;
  assert.equal(await g.home.drive(id), "waiting");
  assert.deepEqual(f.reports[2], {
    status: "blocked", maxInputBytes: 400, inputBytes: bytes([...input, question(later.text)]),
    retained: [...retained, "request." + id], omitted: [],
  });
  assert.deepEqual(g.home.inspect(id).attempts, []);
  assert.deepEqual(replies(g.events.readSince(0)), ["First reply"]);
  assert.equal(f.calls.length, 1);
});

test("a mismatched or undisclosed follow-up cannot be removed to fit a window", async t => {
  const f = await queuedWindow(t);
  await f.finish();
  const { g, window, runId, refs } = f;
  window.settledTurns = [runId, "another"];
  window.maxInputBytes = 1;
  const original = History.prototype.project;
  let change = "";
  let retained: string[] = [];
  t.mock.method(History.prototype, "project", function (this: InstanceType<typeof History>, ...args: Parameters<typeof original>) {
    const facts = original.apply(this, args);
    const follow = facts[2]!;
    assert.equal(follow.fact.ref, refs[2]);
    if (change === "run") follow.fact.ref = "follow.another";
    if (change === "role" && follow.fact.kind === "text") follow.fact.speaker = "assistant";
    if (change === "order") {
      const terminal = facts.splice(3, 1)[0]!;
      facts.splice(1, 0, terminal);
    }
    if (change === "disclosure") follow.fact = { kind: "project", ref: follow.fact.ref, text: second.text };
    retained = facts.map(item => item.fact.ref);
    return facts;
  });
  for (change of ["run", "role", "order", "disclosure"]) {
    const before = f.reports.length;
    assert.equal(await g.admit({ ...later, clientId: change }), "accepted");
    const id = f.facts().at(-1)!.runId;
    assert.equal(await g.home.drive(id), "waiting");
    const { attempts, pending } = g.home.inspect(id);
    assert.deepEqual(attempts, []);
    if (change === "disclosure") {
      assert.equal(pending?.text, "unauthorized");
      assert.equal(f.reports.length, before);
    } else {
      assert.equal(pending?.text, "Essential context exceeds the input byte limit");
      assert.equal(f.reports.length, before + 1);
      assert.deepEqual(f.reports[before]?.retained, retained);
      assert.deepEqual(f.reports[before]?.omitted, []);
    }
    assert.equal(await g.handler.stopRun(id), true);
  }
  assert.equal(f.calls.length, 2);
});

test("the paired queue survives a lost receipt, publishes two answers and projects the public exchange once", async t => {
  const f = fixture(t);
  const g = await f.open(true);
  const target = await g.begin();
  const { runId } = target;
  const firstTask = await f.generation(runId);
  const original = await f.inputs(runId);
  assert.equal(original.length, 1);
  assert.equal(original[0]?.requestId, runId + ".0");
  const view = openRunView(state, g.events);
  t.after(() => view.close());
  const lost = new AbortController();
  const dropped = assert.rejects(g.post(second, f.owner.token, AbortSignal.any([lost.signal, timeout()])), /abort/i);
  try {
    await until(() => f.facts().length === 3);
    await g.committed.promise;
    lost.abort();
    await dropped;
  } finally {
    g.deliver.resolve();
  }
  const receipt = { clientId: second.clientId, conversationId: "alfred", runId };
  assert.deepEqual(f.stored.lookup("owner", second), { status: "duplicate", kind: "steered", receipt });
  assert.deepEqual(f.facts().map(fact => fact.kind), ["accepted", "claimed", "steered"]);
  assert.throws(() => readJournalHistory(f.journal, "owner"));
  const queued = await f.inputs(runId);
  assert.deepEqual(queued.map(item => item.status), ["placed", "queued"]);
  assert.deepEqual(queued[0], original[0]);
  assert.notEqual(queued[1]?.requestId, original[0]?.requestId);
  assert.equal(await f.generation(runId), firstTask);
  assert.deepEqual(await Promise.all([g.post(second), g.post({ ...second, input: "text" })]), [200, 200]);
  assert.equal(f.calls.length, 1);
  await g.replay(g.events.readSince(0));
  f.one.resolve(answer("First reply"));
  await until(() => f.calls.length === 2 || f.facts().at(-1)?.kind === "waiting");
  assert.equal(f.calls.length, 2, JSON.stringify(f.facts().at(-1)));
  assert.equal(g.home.busyTarget(), undefined);
  assert.deepEqual(replies(g.events.readSince(0)), ["First reply"]);
  assert.deepEqual((await f.inputs(runId)).map(item => item.status), ["done", "placed"]);
  const secondTask = await f.generation(runId);
  assert.notEqual(firstTask, secondTask);
  const firstExchange = [["user", first.text], ["assistant", "First reply"], ["user", second.text]];
  assert.deepEqual(dialogue(f.calls[0]!), firstExchange.slice(0, 1));
  assert.deepEqual(dialogue(f.calls[1]!), firstExchange);
  assert.equal(f.reports[1]?.inputBytes, Buffer.byteLength(JSON.stringify(f.calls[1]!.messages)));
  assert.deepEqual(f.reports[1]?.omitted, []);
  f.two.resolve(answer("Second reply"));
  await until(() => f.facts().at(-1)?.kind === "done");
  assert.deepEqual(f.facts().map(item => item.kind), ["accepted", "claimed", "steered", "replied", "done"]);
  const full = g.events.readSince(0);
  assert.deepEqual(full.map(event => event.type),
    ["message.created", "run.updated", "message.created", "message.created", "message.created", "run.updated"]);
  const sent = full.filter(e => e.type === "message.created").map(e => e.data);
  assert.deepEqual(sent.map(m => m.text), [first.text, second.text, "First reply", "Second reply"]);
  assert.deepEqual(sent.map(m => m.clientId), [first.clientId, second.clientId, undefined, undefined]);
  assert.ok(sent.every(m => m.runId === runId));
  assert.equal(new Set(sent.map(m => m.id)).size, 4);
  const terminal = full.at(-1);
  assert.ok(terminal?.type === "run.updated" && terminal.data.status === "done");
  const summary = g.home.inspect(runId);
  assert.equal(summary.operation, undefined);
  assert.deepEqual(summary.attempts.map(item => item?.status), ["settled", "settled"]);
  assert.equal(new Set(summary.attempts.map(item => item?.attemptId)).size, 2);
  const total = summary.attempts.reduce((sum, item) => sum + item!.actualMicros!, 0);
  assert.equal(summary.spend.runMicros, BigInt(total));
  assert.equal(summary.spend.dayMicros, BigInt(total));
  assert.equal(summary.spend.monthMicros, BigInt(total));
  assert.equal(terminal.data.costUsd, total / 1_000_000);
  assert.equal(terminal.data.model, choice.model);
  assert.ok(view.refresh());
  const list = await fetch(g.url + "runs", { headers: g.headers, signal: timeout() });
  assert.deepEqual(await list.json(), { runs: [terminal.data] });
  const settled = await f.inputs(runId);
  assert.deepEqual(settled.map(item => item.status), ["done", "done"]);
  assert.deepEqual(settled.map(item => item.id), queued.map(item => item.id));
  assert.notEqual(settled[0]?.answer, settled[1]?.answer);
  const storage = await openNodeSqliteStorage(f.file(runId));
  try {
    for (const [index, submission] of settled.entries()) {
      assert.ok(submission.type === "input" && submission.status === "done");
      const user = await storage.entry(submission.entry, context);
      const reply = await storage.entry(submission.answer, context);
      assert.equal(user?.entry.model?.[0]?.content, [first.text, second.text][index]);
      assert.equal(reply?.entry.byTaskId, [firstTask, secondTask][index]);
      const content = reply?.entry.model?.[0]?.content;
      assert.ok(Array.isArray(content));
      const text = content.find(block => block.type === "text");
      assert.equal(text?.text, ["First reply", "Second reply"][index]);
    }
  } finally {
    await storage.close(context);
  }
  assert.doesNotMatch(JSON.stringify(f.facts()), /submissionId|taskId|queuedId|answerId|requestId/);
  assert.equal(await g.post(second), 200);
  await g.replay(full);
  view.close();
  await g.close();
  renameSync(f.file(runId), f.file(runId) + ".retired");
  const fresh = new Map<string, BusyTextTarget>();
  const next = await f.open(false, fresh);
  await next.replay(full);
  assert.equal(await next.post({ ...second, botId: "alfred" }), 200);
  assert.equal(await next.post({ ...second, text: "different" }), 409);
  assert.equal(next.home.busyTarget(), undefined);
  fresh.set(second.clientId, { ...target, position: target.position + 1 });
  assert.equal(await next.post(second), 409);
  fresh.set(third.clientId, target);
  assert.equal(await next.post(third), 409);
  fresh.clear();
  assert.equal(await next.post(first), 200);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(next.events.readSince(0), full);
  assert.deepEqual(next.home.inspect(runId).attempts, summary.attempts);
  assert.equal(await next.post(third), 202);
  await until(() => f.calls.length === 3 && f.facts().at(-1)?.kind === "done");
  assert.deepEqual(dialogue(f.calls[2]!), [...firstExchange, ["assistant", "Second reply"], ["user", third.text]]);
});

test("a fresh host cannot infer a receipt from a completed run without its paired follow-up route", async t => {
  const f = fixture(t);
  const g = await f.open();
  const { runId } = await g.begin();
  assert.equal(await g.post(second), 202);
  f.one.resolve(answer("Original"));
  f.two.resolve(answer("Follow-up"));
  await until(() => f.facts().at(-1)?.kind === "done");
  assert.deepEqual(replies(g.events.readSince(0)), ["Original", "Follow-up"]);
  await g.close();
  const saved = f.facts();
  renameSync(f.file(runId), f.file(runId) + ".retired");
  alter(f.directory, "commands", "DELETE FROM gateway_routes WHERE clientId='again'");
  const fresh = new TurnHome(f.options);
  try {
    assert.throws(() => homeGateway(fresh, choice, new Map(), { busyText: true }));
  } finally {
    await fresh.close();
  }
  assert.deepEqual(f.facts(), saved);
  assert.equal(f.calls.length, 2);
});

test("the active position, caller and command kind cannot cross assignments or the idle boundary", async t => {
  const f = fixture(t);
  const g = await f.open();
  const target = await g.begin();
  for (const wrong of [
    { ...target, runId: "kk22zz" }, { ...target, position: target.position - 1 }, { ...target, clientId: "other" },
    { ...target, attemptId: "356b6dbc-64da-4689-85ad-e63e7adbbd99" }, { ...target, taskId: 1 },
  ]) {
    f.targets.set(second.clientId, wrong);
    assert.equal(await g.post(second), 409);
  }
  f.targets.set(second.clientId, target);
  assert.notEqual(await g.post(second, f.other.token), 202);
  for (const change of [
    { input: "voice" }, { text: " /stop" }, { text: "Bearer synthetic" }, { botId: "guide" },
    { files: [{ path: "inbox/absent" }] },
  ]) assert.notEqual(await g.post({ ...second, ...change }), 202);
  assert.equal(f.facts().length, 2);
  const admissions = await Promise.all([g.post(second), g.post(second)]);
  assert.deepEqual(admissions.sort(), [200, 202]);
  f.targets.set(third.clientId, target);
  assert.equal(await g.post(third), 409);
  assert.equal(await g.post({ ...second, text: "changed" }), 409);
  f.targets.set(second.clientId, { ...target, position: 1 });
  assert.equal(await g.post(second), 409);
  f.targets.delete(second.clientId);
  assert.equal(await g.post(second), 409);
  f.targets.set(second.clientId, target);
  f.one.resolve(answer("Done"));
  f.two.resolve(answer("Also done"));
  await until(() => f.facts().at(-1)?.kind === "done");
  assert.equal(await g.post(third), 409);
  assert.equal(await g.post(second), 200);
  assert.equal(f.calls.length, 2);
  await g.close();
  const home = new TurnHome(f.options);
  try {
    assert.throws(() => homeGateway(home, { ...beta, disclose: ["text"] }, f.targets, { busyText: true }));
  } finally {
    await home.close();
  }
});

test("equivalent target fields survive different insertion order at admission, retry and reopen", async t => {
  const f = fixture(t);
  const g = await f.open();
  const target = await g.begin();
  const { runId, position, clientId, attemptId } = target;
  f.targets.set(second.clientId, { attemptId, clientId, position, runId });
  assert.equal(await g.post(second), 202);
  f.targets.set(second.clientId, target);
  assert.equal(await g.post(second), 200);
  f.one.resolve(answer("First reply"));
  f.two.resolve(answer("Second reply"));
  await until(() => ["waiting", "done"].includes(f.facts().at(-1)!.kind));
  assert.equal(f.facts().at(-1)?.kind, "done");
  const full = g.events.readSince(0);
  assert.deepEqual(replies(full), ["First reply", "Second reply"]);
  await g.close();
  const next = await f.open();
  f.targets.set(second.clientId, { position, runId, attemptId, clientId });
  assert.equal(await next.post(second), 200);
  assert.deepEqual(next.events.readSince(0), full);
  assert.equal(f.calls.length, 2);
});

test("a first-reply observer losing the settled charge blocks the next dispatch without retracting the reply", async t => {
  const f = fixture(t);
  const g = await f.open();
  const { runId } = await g.begin();
  assert.equal(await g.post(second), 202);
  let lost = false;
  const detach = g.events.subscribe(event => {
    if (event.type !== "message.created" || event.data.direction !== "out" || event.data.text !== "First reply") return;
    alter(f.directory, "core", "DELETE FROM budget_attempts WHERE purpose='initial'");
    lost = g.home.inspect(runId).attempts[0] === undefined;
  });
  t.after(detach);
  f.one.resolve(answer("First reply"));
  await until(() => f.calls.length > 1 || f.facts().at(-1)?.kind === "waiting");
  assert.equal(lost, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.facts().at(-1)?.kind, "waiting");
  assert.deepEqual(replies(g.events.readSince(0)), ["First reply"]);
  assert.equal(f.stored.lookup("owner", second)?.status, "duplicate");
});

test("a committed retry is independent of another run's cancelled admission", { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const started = Promise.withResolvers<void>();
  f.options.runtime = piRuntime(input => {
    f.calls.push(input);
    if (f.calls.length === 1) return f.one.promise;
    if (f.calls.length === 2) return answer("Second reply");
    started.resolve();
    return f.two.promise;
  });
  const g = await f.open();
  const a = await g.begin();
  assert.equal(await g.post(second), 202);
  f.one.resolve(answer("First reply"));
  assert.equal(await g.home.drive(a.runId), "done");
  assert.equal(await g.post(third), 202);
  await started.promise;
  const b = g.home.busyTarget();
  assert.ok(b);
  assert.notEqual(b.runId, a.runId);
  const fourth = { ...second, clientId: "fourth", text: "Another follow-up" };
  const admission = g.home.submitBusy(fourth, b);
  assert.equal(g.home.busyTarget(), undefined);
  const retry = g.home.submitBusy(second, a);
  const stop = g.home.stop(b.runId);
  assert.deepEqual(await Promise.all([admission, retry, stop]), ["conflict", "duplicate", true]);
  f.two.resolve(answer("Late reply"));
  assert.equal(f.stored.lookup("owner", fourth), undefined);
  assert.deepEqual(f.stored.lookup("owner", second), {
    status: "duplicate", kind: "steered", receipt: { clientId: second.clientId, conversationId: "alfred", runId: a.runId },
  });
  assert.equal(f.calls.length, 3);
});

test("a held target cannot start new work after the first answer won", async t => {
  const f = fixture(t);
  const g = await f.open();
  await g.begin();
  f.one.resolve(answer("Complete"));
  await until(() => f.facts().at(-1)?.kind === "done");
  assert.equal(await g.post(second), 409);
  assert.equal(f.calls.length, 1);
  assert.equal(f.stored.lookup("owner", second), undefined);
});

test("a Pi queue entry alone cannot survive failure to persist the Alfred command as an accepted input", async t => {
  const f = fixture(t);
  const g = await f.open();
  const { runId } = await g.begin();
  f.journal.exec("BEGIN IMMEDIATE");
  try {
    assert.equal(await g.post(second), 409);
    assert.deepEqual((await f.inputs(runId)).map(item => item.status), ["placed", "queued"]);
  } finally {
    f.journal.exec("ROLLBACK");
  }
  f.one.resolve(answer("Late first"));
  await until(() => f.facts().at(-1)?.kind === "waiting");
  await g.close();
  const next = await f.open();
  assert.equal(await next.post(second), 409);
  assert.equal(await next.home.drive(runId), "waiting");
  assert.deepEqual(f.facts().map(fact => fact.kind), ["accepted", "claimed", "waiting"]);
  assert.equal(f.stored.lookup("owner", second), undefined);
  assert.deepEqual(replies(next.events.readSince(0)), []);
  assert.equal(f.calls.length, 1);
});

test("stopping between replies preserves the public exchange for a new chat after reopen", { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const g = await f.open();
  const { runId } = await g.begin();
  assert.equal(await g.post(second), 202);
  const stopped = Promise.withResolvers<boolean>();
  const detach = g.events.subscribe(event => {
    if (event.type === "message.created" && event.data.direction === "out" && event.data.runId === runId) {
      stopped.resolve(g.home.stop(runId));
    }
  });
  t.after(detach);
  f.one.resolve(answer("First reply"));
  assert.equal(await stopped.promise, true);
  assert.deepEqual(f.facts().map(event => event.kind), ["accepted", "claimed", "steered", "replied", "stopped"]);
  assert.deepEqual(g.home.inspect(runId).attempts.map(item => item?.status), ["settled"]);
  assert.equal(f.calls.length, 1);
  await g.close();
  const next = await f.open(false, new Map());
  assert.equal(await next.post(second), 200);
  assert.equal(f.calls.length, 1);
  assert.equal(await next.post(third), 202);
  f.two.resolve(answer("Third reply"));
  await until(() => ["done", "waiting"].includes(f.facts().at(-1)!.kind));
  assert.equal(f.facts().at(-1)?.kind, "done");
  assert.notEqual(f.facts().at(-1)?.runId, runId);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(dialogue(f.calls[1]!), [
    ["user", first.text], ["assistant", "First reply"], ["user", second.text], ["user", third.text],
  ]);
  assert.deepEqual(replies(next.events.readSince(0)), ["First reply", "Third reply"]);
});

for (const phase of [1, 2]) {
  for (const action of ["stop", "close", "revoke"] as const) {
    test(action + " during call " + phase + " preserves the committed prefix and prevents late delivery", async t => {
      const f = fixture(t);
      const g = await f.open();
      const { runId } = await g.begin();
      assert.equal(await g.post(second), 202);
      if (phase === 2) {
        f.one.resolve(answer("Saved"));
        await until(() => f.calls.length === 2 || f.facts().at(-1)?.kind === "waiting");
        assert.equal(f.calls.length, 2, JSON.stringify(f.facts().at(-1)));
      }
      const expected = phase === 2 ? ["Saved"] : [];
      assert.deepEqual(replies(g.events.readSince(0)), expected);
      if (action === "stop") {
        assert.equal(await g.post({ type: "run.stop", runId }), 202);
        assert.equal(f.facts().at(-1)?.kind, "stopped");
      } else if (action === "close") {
        await g.close();
        renameSync(f.file(runId), f.file(runId) + ".lost");
      } else {
        f.devices.revokeDevice(f.owner.id);
      }
      f.one.resolve(answer("Late"));
      f.two.resolve(answer("Too late"));
      if (action === "revoke") {
        await until(() => f.facts().at(-1)?.kind === "waiting");
        await g.close();
      } else {
        await g.close();
        const next = await f.open();
        if (action === "close") await until(() => f.facts().at(-1)?.kind === "waiting");
        assert.equal(await next.post(second), 200);
        const summary = next.home.inspect(runId);
        assert.equal(summary.state, action === "close" ? "waiting" : "stopped");
        assert.equal(summary.attempts[phase - 1]?.status, "unresolved");
        assert.deepEqual(replies(next.events.readSince(0)), expected);
        await next.replay(next.events.readSince(0));
      }
      assert.equal(f.calls.length, phase);
      assert.equal(f.facts().filter(item => item.kind === "steered").length, 1);
      assert.equal(f.facts().filter(item => item.kind === "replied").length, phase - 1);
      assert.ok(!f.facts().some(item => item.kind === "done"));
    });
  }
}

for (const limit of ["run", "day", "month", "window"] as const) {
  test("a second request denied by the " + limit + " limit leaves an answer and an outstanding decision", async t => {
    const f = fixture(t, limit);
    const g = await f.open();
    const { runId } = await g.begin();
    assert.equal(await g.post(second), 202);
    f.one.resolve(answer("First reply"));
    await until(() => f.facts().at(-1)?.kind === "waiting");
    assert.deepEqual(replies(g.events.readSince(0)), ["First reply"]);
    assert.match(g.home.inspect(runId).pending!.text, limit === "window" ? /input byte limit/ : /budget denied/);
    assert.equal(f.calls.length, 1);
    assert.equal(await g.post(second), 200);
    await g.close();
    const next = await f.open();
    assert.equal(await next.home.drive(runId), "waiting");
    assert.equal(f.calls.length, 1);
  });
}

test("a tool response cannot open a question or dispatch a queued follow-up", async t => {
  const f = fixture(t);
  const g = await f.open();
  await g.begin();
  assert.equal(await g.post(second), 202);
  f.one.resolve({ kind: "write", input: { computer: "locked", path: "notes/x.md", content: "test" } });
  await until(() => f.facts().at(-1)?.kind === "waiting");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(replies(g.events.readSince(0)), []);
  assert.ok(!g.events.readSince(0).some(item => item.type === "question.asked"));
});

for (const damage of ["route", "receipt", "charge", "selection"] as const) {
  test("a changed " + damage + " cannot authorize a second request", async t => {
    const f = fixture(t);
    const g = await f.open();
    await g.begin();
    assert.equal(await g.post(second), 202);
    if (damage === "route") alter(f.directory, "commands", "DELETE FROM gateway_routes WHERE clientId='again'");
    if (damage === "receipt") alter(f.directory, "core", "UPDATE turn_calls SET request='other'");
    if (damage === "charge") alter(f.directory, "core", "DELETE FROM budget_attempts");
    if (damage === "selection") alter(f.directory, "core", "UPDATE model_proposals SET card=json_set(card,'$.choice.model','maple-2')");
    f.one.resolve(answer("First reply"));
    await until(() => f.facts().at(-1)?.kind === "waiting");
    assert.equal(f.calls.length, 1);
    assert.ok(!f.facts().some(item => item.kind === "done"));
  });
}

test("current-target admission binds synchronously and never falls back to idle after a stop", async t => {
  const f = fixture(t);
  const home = new TurnHome(f.options);
  try {
    const g = homeGateway(home, choice, undefined, { busyText: "current" });
    const original = g.admit(first);
    const early = g.admit(second);
    assert.deepEqual(await Promise.all([original, early]), ["accepted", "conflict"]);
    await until(() => f.calls.length === 1);
    const target = home.busyTarget();
    assert.ok(target);
    const queued = g.admit(second);
    assert.equal(home.busyTarget(), undefined);
    const retry = g.admit(second);
    const competing = g.admit(third);
    const stop = g.handler.stopRun(target.runId);
    const late = g.admit({ ...third, clientId: "late" });
    assert.deepEqual(await Promise.all([queued, retry, competing, stop, late]), ["conflict", "conflict", "conflict", true, "conflict"]);
    assert.equal(await g.admit(first), "duplicate");
    assert.deepEqual(f.facts().map(event => event.kind), ["accepted", "claimed", "stopped"]);
    assert.equal(f.calls.length, 1);
  } finally {
    f.one.resolve(answer("Late first answer"));
    await home.close();
  }
});

test("concurrent admissions join only the matching receipt and recheck its original route", async t => {
  const f = fixture(t);
  const home = new TurnHome(f.options);
  try {
    const g = homeGateway(home, choice, undefined, { busyText: "current" });
    assert.equal(await g.admit(first), "accepted");
    await until(() => f.calls.length === 1);
    const attempts = [
      g.admit(second), g.admit({ ...second, input: "text" }), g.admit({ ...second, text: "Changed" }),
      g.admit(third), g.admit(first),
    ];
    assert.deepEqual(await Promise.all(attempts), ["accepted", "duplicate", "conflict", "conflict", "duplicate"]);
    assert.equal(f.calls.length, 1);
    alter(f.directory, "commands", "DELETE FROM gateway_routes WHERE clientId='again'");
    assert.equal(await g.admit(second), "conflict");
    assert.equal(await g.admit(first), "conflict");
    assert.deepEqual(f.facts().map(event => event.kind), ["accepted", "claimed", "steered"]);
  } finally {
    f.one.resolve(answer("Late first answer"));
    await home.close();
  }
});

test("two attempts for the same client ID both fail when the queue cannot save its receipt", async t => {
  const f = fixture(t);
  const home = new TurnHome(f.options);
  try {
    const g = homeGateway(home, choice, undefined, { busyText: "current" });
    assert.equal(await g.admit(first), "accepted");
    await until(() => f.calls.length === 1);
    const target = home.busyTarget();
    assert.ok(target);
    f.journal.exec("BEGIN IMMEDIATE");
    try {
      const pending = g.admit(second);
      const retry = g.admit(second);
      assert.deepEqual(await Promise.all([pending, retry]), ["conflict", "conflict"]);
      assert.deepEqual((await f.inputs(target.runId)).map(item => item.status), ["placed", "queued"]);
    } finally {
      f.journal.exec("ROLLBACK");
    }
    f.one.resolve(answer("Late answer"));
    assert.equal(await home.drive(target.runId), "waiting");
    assert.equal(await g.admit(second), "conflict");
    assert.equal(f.stored.lookup("owner", second), undefined);
    assert.deepEqual(f.facts().map(event => event.kind), ["accepted", "claimed", "waiting"]);
    assert.equal(f.calls.length, 1);
  } finally {
    await home.close();
  }
});
