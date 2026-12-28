import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";

import type { Occurrence, Receipt } from "../initiative/index.ts";
import type { Choice, ModelRequest } from "../models/index.ts";

const root = mkdtempSync(join(tmpdir(), "allowance-"));
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = join(root, "workspace");
after(() => rmSync(root, { recursive: true, force: true }));

const { EventLog } = await import("../../events.ts");
const { SETTINGS_MIRROR_FILE } = await import("../../settings/store.ts");
const { TaskStore } = await import("../../tasks/store.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { openHomeWithSpend } = await import("../budget/settings.ts");
const { AppFeed } = await import("../feed/index.ts");
const { Deliveries } = await import("../gateway/events.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { Initiative } = await import("../initiative/index.ts");
const { alpha, fixture, initial } = await import("./fixtures.ts");
const { piRuntime } = await import("./pi.ts");

const detail = new URL("../../../fixtures/api/responses/settings-detail-speech-voices.json", import.meta.url);
const { settings, speechVoices } = JSON.parse(readFileSync(detail, "utf8"));
mkdirSync(dirname(SETTINGS_MIRROR_FILE), { recursive: true });
writeFileSync(SETTINGS_MIRROR_FILE, JSON.stringify(settings));

const primary = { provider: "route", model: "haiku" };
const specialist = { provider: "map", model: "sonnet" };
const identity = { owner: "owner", bot: "alfred" };
const quiet = { result: { kind: "quiet", note: "No change." }, micros: 20 };
const message = { result: { kind: "message", text: "A shorter route." }, micros: 30 };
const report = { result: { kind: "report", text: "PRIVATE-report" }, micros: 8 };

async function setup(t: TestContext) {
  const f = await fixture(t);
  const clock = { at: Date.parse("2026-01-30T12:00:00Z") };
  const now = () => new Date(clock.at);
  const limits = { timeZone: "UTC", dayMicros: 10_000, monthMicros: 10_000 };
  const policy = { now, limits: () => limits };
  const grants = new Map<string, Occurrence>();
  const selections = new Map<string, Choice>();
  const authority = { grantReads: 0, choiceReads: 0, exposed: false };
  function checkReceiver(receiver: unknown) {
    if (receiver && typeof receiver === "object") {
      if ("current" in receiver || "budget" in receiver || "db" in receiver || "models" in receiver) authority.exposed = true;
    }
  }
  const calls: { request: ModelRequest; attempt: string }[] = [];
  const helper = {
    ...specialist, capabilities: ["text"] as const, boundMicros: 40,
    reply: async (): Promise<Receipt> => report,
    invoke(request: ModelRequest, attempt: string) {
      checkReceiver(this);
      calls.push({ request, attempt });
      return helper.reply();
    },
  };
  const adapter = {
    ...primary, boundMicros: 1500,
    reply: async (): Promise<Receipt> => quiet,
    invoke(request: ModelRequest, attempt: string) {
      checkReceiver(this);
      calls.push({ request, attempt });
      return adapter.reply();
    },
  };
  const chat = {
    reply: async () => {},
    started: Promise.withResolvers<void>(),
    aborted: Promise.withResolvers<void>(),
  };
  const runtime = piRuntime(async (request, signal) => {
    f.calls.push(request);
    signal.addEventListener("abort", () => chat.aborted.resolve(), { once: true });
    chat.started.resolve();
    await chat.reply();
    return { kind: "answer", text: "Chat complete." };
  });
  function wake(id: string): Occurrence {
    return {
      ...identity, ...primary, id, actor: "main", source: "wake", grantId: "grant-" + id,
      scheduledAt: clock.at, expiresAt: clock.at + 100_000, instruction: "Check the route.", maxMicros: 1500,
    };
  }
  function assisted(id: string): Occurrence {
    const o = wake(id);
    return {
      ...o, maxMicros: 1508,
      helper: {
        ...specialist, role: "specialist", bot: o.bot, principal: o.owner, parentGrantId: o.grantId,
        brief: "PRIVATE-brief", facts: [], expiresAt: o.expiresAt,
      },
    };
  }
  async function open(mode: "create" | "resume" = "create", dictation = false) {
    const store = new EventLog(join(f.root, "tasks.jsonl"));
    const tasks = new TaskStore({ events: store, file: join(f.root, "tasks.json"), now });
    const host = {
      tasks, taskEvents: store, adapter, helper,
      grant(this: unknown, id: string) {
        checkReceiver(this);
        authority.grantReads++;
        return grants.get(id);
      },
      choice(this: unknown, id: string, role: string) {
        checkReceiver(this);
        authority.choiceReads++;
        return selections.get(id + "." + role);
      },
    };
    const { home, readHomeSpend } = openHomeWithSpend({ ...f.options(runtime), policy, initiative: host, dictation });
    const initiative = home.initiative!;
    const errors: Error[] = [];
    const deliveries = new Deliveries(home, () => false);
    const feed = new AppFeed({
      database: join(f.root, "feed.sqlite"), mode, home: deliveries, store, initiative,
      binding: { ...identity, home: "chat", store: "tasks", initiative: "side" },
      onError: error => { errors.push(error); },
    });
    function close() {
      feed.close();
      return home.close();
    }
    const server = createServer(createHandler({
      workspace: join(f.root, "workspace"), devices: f.devices, appDeviceId: f.owner.id, readHomeSpend,
    }));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await close();
      assert.deepEqual(errors, []);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/settings";
    async function check(today: number | null, month = today) {
      const headers = { Authorization: "Bearer " + f.owner.token };
      const response = await fetch(url, { headers });
      if (today === null || month === null) {
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "The spend is not available." });
        return;
      }
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        settings, speechVoices, spentTodayUsd: today / 1_000_000, spentMonthUsd: month / 1_000_000,
      });
    }
    function approve(o: Occurrence) {
      grants.set(o.grantId, structuredClone(o));
      selections.set(o.grantId + ".primary", { ...primary, disclose: ["project"] });
      if (o.helper) selections.set(o.grantId + ".specialist", { ...specialist, disclose: ["project"] });
      return initiative.queue(o);
    }
    return { home, initiative, approve, check, feed, close, tasks, store };
  }
  return { ...f, clock, limits, chat, adapter, helper, side: calls, grants, selections, authority, wake, assisted, open };
}

for (const limit of ["dayMicros", "monthMicros"] as const) {
  test("a Pi request holds the last " + limit + " against a wake", async t => {
    const f = await setup(t);
    f.limits[limit] = 1500;
    const release = Promise.withResolvers<void>();
    f.chat.reply = () => release.promise;
    const { home, initiative, approve, check } = await f.open();
    const chat = initial(home);
    const wake = approve(f.wake("late"));
    const work = home.drive(chat);
    await Promise.race([f.chat.started.promise, work]);
    try {
      assert.equal(f.calls.length, 1);
      await check(0);
      assert.equal(await initiative.run(wake), "blocked");
      const [claim] = home.inspect(chat).attempts;
      f.limits[limit] = claim!.maxMicros + f.helper.boundMicros - 1;
      const helper = approve(f.assisted("late-review"));
      assert.equal(await initiative.run(helper), "blocked");
      assert.equal(initiative.inspect(helper).helperAttemptId, undefined);
      assert.deepEqual(f.side, []);
    } finally {
      release.resolve();
      await work;
    }
    assert.equal(await work, "done");
    const charge = home.inspect(chat).attempts[0]!;
    assert.ok(charge.actualMicros);
    await check(charge.actualMicros);
  });

  test("a wake holds the last " + limit + " against a Pi request", async t => {
    const f = await setup(t);
    f.limits[limit] = 1500;
    const release = Promise.withResolvers<Receipt>();
    f.adapter.reply = () => release.promise;
    const { home, initiative, approve, check, feed } = await f.open();
    const chat = initial(home);
    const wake = approve(f.wake("early"));
    const work = initiative.run(wake);
    try {
      assert.equal(f.side.length, 1);
      await check(0);
      assert.equal(await home.drive(chat), "waiting");
      assert.deepEqual(f.calls, []);
      assert.equal(feed.lastId(), 3);
      assert.equal(home.inspect(chat).pending?.text, "budget denied");
    } finally {
      release.resolve(quiet);
      await work;
    }
    assert.equal(await work, "quiet");
    assert.equal(initiative.inspect(wake).attemptId, f.side[0]!.attempt);
    await check(quiet.micros);
  });
}

test("chat, a final quiet task and a reviewed wake share receipts and one app cursor", async t => {
  const f = await setup(t);
  const first = await f.open();
  const { tasks, store, feed, home, initiative, approve, check } = first;
  const at = new Date(f.clock.at + 1000).toISOString();
  tasks.create({ title: "Route", brief: "Check the route.", schedule: { kind: "once", at } }, "manual");
  f.clock.at = Date.parse(at);
  const occurrences = tasks.takeDue();
  assert.equal(occurrences.length, 1);
  const { task } = occurrences[0]!;
  assert.equal(task.status, "done");
  const due = approve({ ...f.wake(task.id), source: "task", taskEventId: store.lastId() });
  const hold = Promise.withResolvers<Receipt>();
  f.adapter.reply = () => hold.promise;
  const taskWork = initiative.run(due);
  const chat = initial(home);
  const release = Promise.withResolvers<void>();
  f.chat.reply = () => release.promise;
  const work = home.drive(chat);
  const review = Promise.withResolvers<Receipt>();
  try {
    await Promise.race([f.chat.started.promise, work]);
    assert.equal(f.calls.length, 1);
    assert.equal(feed.lastId(), 4);
    const turn = home.inspect(chat);
    const attempt = turn.attempts[0]!;
    assert.ok(turn.model?.status === "running");
    assert.equal(turn.model.id, attempt.attemptId);
    assert.equal(attempt.status, "dispatched");
    assert.equal(attempt.model, alpha.model);
    assert.equal(f.calls[0]!.provider, alpha.provider);
    assert.equal(f.calls[0]!.model, alpha.model);
    assert.equal(turn.spend.dayMicros, BigInt(attempt.maxMicros + 1500));
    assert.deepEqual(turn.spend.pending.map(item => item.attemptId).sort(), [attempt.attemptId, f.side[0]!.attempt].sort());
    await check(0);
    hold.resolve(quiet);
    assert.equal(await taskWork, "quiet");
    assert.equal(initiative.inspect(due).attemptId, f.side[0]!.attempt);
    await check(20);
    const wake = approve(f.assisted("review"));
    f.helper.reply = () => review.promise;
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Receipt>();
    f.adapter.reply = () => {
      started.resolve();
      return answer.promise;
    };
    const wakeWork = initiative.run(wake);
    const helperId = f.side[1]!.attempt;
    assert.equal(initiative.inspect(wake).helperAttemptId, helperId);
    const helper = home.inspect(chat).spend.pending.find(item => item.attemptId === helperId);
    assert.deepEqual(helper, {
      ownerId: "owner", runId: wake, attemptId: helperId, model: specialist.model, purpose: "specialist",
      day: "2026-01-30", month: "2026-01", maxMicros: 40, runCapMicros: 1508, status: "dispatched",
      reason: null, actualMicros: null,
    });
    assert.equal(feed.lastId(), 5);
    review.resolve(report);
    await Promise.race([started.promise, wakeWork]);
    assert.equal(f.side.length, 3);
    await check(28);
    assert.equal(initiative.inspect(wake).attemptId, f.side[2]!.attempt);
    assert.equal(home.inspect(chat).spend.monthMicros, BigInt(28 + 1500 + attempt.maxMicros));
    answer.resolve(message);
    assert.equal(await wakeWork, "message");
    assert.equal(await initiative.run(wake), "message");
    assert.equal(initiative.inspect(wake).outcome?.run.costUsd, 0.000038);
    assert.equal(feed.lastId(), 7);
    await check(58);
    assert.deepEqual(f.side.map(({ request: { provider, model } }) => ({ provider, model })), [primary, specialist, primary]);
    assert.deepEqual(f.side[1]!.request.facts, [{ kind: "project", ref: "brief." + wake, text: "PRIVATE-brief" }]);
    assert.deepEqual(f.side[2]!.request.facts.at(-1), {
      kind: "project", ref: "report." + f.side[1]!.attempt, text: "PRIVATE-report",
    });
    assert.equal(new Set([attempt.attemptId, ...f.side.map(item => item.attempt)]).size, 4);
  } finally {
    release.resolve();
    hold.resolve(quiet);
    review.resolve(report);
    await work;
  }
  assert.equal(await work, "done");
  const { attempts, spend } = home.inspect(chat);
  const total = attempts[0]!.actualMicros! + 58;
  assert.equal(spend.dayMicros, BigInt(total));
  assert.equal(spend.monthMicros, BigInt(total));
  assert.deepEqual(spend.pending, []);
  await check(total);
  const history = feed.readSince(0);
  assert.deepEqual(history.map(event => event.type), [
    "task.updated", "task.updated", "message.created", "run.updated", "run.updated",
    "run.updated", "message.created", "message.created", "run.updated",
  ]);
  assert.deepEqual(history.flatMap(event => event.type === "message.created" ? [event.data.direction] : []), ["in", "out", "out"]);
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE-|grant-/);
  await first.close();
  const next = await f.open("resume");
  await check(null);
  await next.check(total);
  assert.deepEqual(next.feed.readSince(0), history);
  assert.deepEqual(next.home.inspect(chat).attempts, attempts);
  assert.equal(await next.initiative.run(due), "quiet");
  assert.equal(await next.home.drive(chat), "done");
  assert.equal(f.calls.length, 1);
  assert.equal(f.side.length, 3);
  f.clock.at = Date.parse("2026-01-30T23:59:59Z");
  const late = Promise.withResolvers<Receipt>();
  f.adapter.reply = () => late.promise;
  const rollover = next.initiative.run(next.approve(f.wake("midnight")));
  assert.equal(f.side.length, 4);
  f.clock.at += 1000;
  await next.check(0, total);
  late.resolve(quiet);
  assert.equal(await rollover, "quiet");
  await next.check(0, total + quiet.micros);
  f.clock.at = Date.parse("2026-02-01T00:00:00Z");
  await next.check(0);
});

test("a prior selection, paired read or chat model cannot grant a side assignment", async t => {
  const f = await setup(t);
  const { home, approve, initiative, check, feed, close } = await f.open();
  for (const key of ["db", "budget", "models", "owner", "now", "limits", "policy", "session"]) {
    assert.equal(key in initiative, false);
  }
  const id = initial(home);
  assert.equal(await home.drive(id), "done");
  assert.equal(feed.lastId(), 4);
  assert.throws(() => initiative.queue(f.wake("unapproved")), /denied/i);
  assert.equal(await initiative.run(approve(f.wake("first"))), "quiet");
  assert.ok(f.authority.grantReads && f.authority.choiceReads);
  assert.equal(f.authority.exposed, false);
  const settled = home.inspect(id).attempts[0]!.actualMicros! + 20;
  await check(settled);
  for (const role of ["primary", "specialist"]) {
    const o = f.assisted(role);
    const run = approve(o);
    f.selections.delete(o.grantId + "." + role);
    assert.equal(await initiative.run(run), "blocked");
    const other = f.assisted("other-" + role);
    const denied = approve(other);
    f.selections.set(other.grantId + "." + role, alpha);
    assert.equal(await initiative.run(denied), "blocked");
  }
  const over = approve({ ...f.assisted("short"), maxMicros: 1507 });
  assert.equal(await initiative.run(over), "blocked");
  await check(settled + 8);
  assert.equal(f.side.length, 2);
  assert.equal(f.calls.length, 1);
  await close();
  const plain = openHomeWithSpend(f.options());
  try {
    assert.equal(plain.home.initiative, undefined);
  } finally {
    await plain.home.close();
  }
});

for (const micros of [null, 41]) {
  test("a specialist receipt of " + micros + " blocks chat and wake across reopening", async t => {
    const f = await setup(t);
    f.helper.reply = async () => ({ ...report, micros });
    const first = await f.open();
    const id = first.approve(f.assisted("missing"));
    assert.equal(await first.initiative.run(id), "unresolved");
    const chat = initial(first.home);
    assert.equal(await first.home.drive(chat), "waiting");
    const [pending] = first.home.inspect(chat).spend.pending;
    assert.equal(pending!.status, "unresolved");
    assert.equal(pending!.actualMicros, micros);
    assert.equal(pending!.attemptId, f.side[0]!.attempt);
    assert.equal(first.home.inspect(chat).spend.dayMicros, BigInt(micros ?? 40));
    await first.check(null);
    const history = first.feed.readSince(0);
    await first.close();
    const next = await f.open("resume");
    assert.deepEqual(next.feed.readSince(0), history);
    await next.check(null);
    assert.equal(await next.initiative.run(id), "unresolved");
    assert.equal(await next.initiative.run(next.approve(f.wake("late"))), "blocked");
    assert.equal(await next.home.drive(chat), "waiting");
    assert.deepEqual(next.home.inspect(chat).spend.pending, [pending]);
    assert.equal(f.side.length, 1);
    assert.deepEqual(f.calls, []);
  });
}

test("a missing chat receipt blocks later initiative without retrying the provider", async t => {
  const f = await setup(t);
  f.chat.reply = async () => { throw new Error("Receipt lost"); };
  const { home, approve, initiative, check } = await f.open();
  const chat = initial(home);
  assert.equal(await home.drive(chat), "waiting");
  assert.equal(home.inspect(chat).attempts[0]!.status, "unresolved");
  await check(null);
  assert.equal(await initiative.run(approve(f.assisted("later"))), "blocked");
  assert.deepEqual(f.side, []);
  assert.equal(f.calls.length, 1);
});

for (const change of ["stop", "revoke", "owner", "selection"]) {
  test(change + " before a specialist returns permits billing but no review or message", async t => {
    const f = await setup(t);
    const release = Promise.withResolvers<Receipt>();
    f.helper.reply = () => release.promise;
    const first = await f.open();
    const o = f.assisted("early");
    const id = first.approve(o);
    const work = first.initiative.run(id);
    assert.equal(f.side.length, 1);
    if (change === "stop") first.initiative.stop(id);
    if (change === "revoke") f.grants.clear();
    if (change === "selection") f.selections.delete(o.grantId + ".primary");
    if (change === "owner") f.devices.revokeDevice(f.owner.id);
    const before = { ...f.authority };
    release.resolve(report);
    assert.equal(await work, "stopped");
    assert.equal(f.side.length, 1);
    if (change === "owner") {
      assert.deepEqual(f.authority, before);
      assert.throws(() => first.initiative.queue(f.wake("late")), /closed/);
      assert.throws(() => first.initiative.events(), /closed/);
      await assert.rejects(first.initiative.run(id), /closed/);
    } else {
      await first.check(8);
      assert.equal(first.feed.lastId(), 0);
    }
  });
}

test("closing fences a pending wake and a late receipt cannot release its hold on reopen", { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const release = Promise.withResolvers<Receipt>();
  f.adapter.reply = () => release.promise;
  const first = await f.open();
  const id = first.approve(f.wake("pending"));
  const reader = Initiative.deliveries(first.initiative, identity.owner, identity.bot, first.store);
  const view = reader.snapshot();
  const work = first.initiative.run(id);
  assert.equal(f.side.length, 1);
  const reads = { ...f.authority };
  await first.close();
  assert.equal(await work, "stopped");
  assert.deepEqual(f.authority, reads);
  assert.throws(() => first.home.initiative, /closed/);
  assert.throws(() => first.initiative.queue(f.wake("another")), /closed/);
  assert.throws(() => first.initiative.events(), /closed/);
  assert.throws(() => first.initiative.inspect(id), /closed/);
  assert.throws(() => first.initiative.stop(id), /closed/);
  assert.throws(() => Initiative.deliveries(first.initiative, identity.owner, identity.bot, first.store), /closed/);
  assert.throws(() => reader.subscribe(() => {}), /closed/);
  assert.throws(() => reader.snapshot(), /closed/);
  assert.throws(() => view.readSince(0, 1), /closed/);
  await assert.rejects(first.initiative.run(id), /closed/);
  const next = await f.open("resume");
  const chat = initial(next.home);
  assert.equal(await next.home.drive(chat), "waiting");
  const before = next.home.inspect(chat).spend;
  assert.equal(before.pending[0]!.status, "unresolved");
  assert.equal(before.pending[0]!.attemptId, f.side[0]!.attempt);
  release.resolve(message);
  await first.check(null);
  await next.check(null);
  assert.deepEqual(next.home.inspect(chat).spend, before);
  assert.equal(next.feed.lastId(), 3);
  assert.equal(await next.initiative.run(id), "stopped");
  assert.deepEqual(next.initiative.events(), []);
  assert.equal(f.side.length, 1);
  assert.deepEqual(f.calls, []);
});

test("closing a shared home does not wait for an unresponsive Pi script", { timeout: 10_000 }, async t => {
  const f = await setup(t);
  const release = Promise.withResolvers<void>();
  f.chat.reply = () => release.promise;
  const first = await f.open();
  const chat = initial(first.home);
  const work = first.home.drive(chat);
  await Promise.race([f.chat.started.promise, work]);
  const [attempt] = first.home.inspect(chat).attempts;
  assert.equal(attempt!.status, "dispatched");
  await first.close();
  assert.equal(await work, "waiting");
  const next = await f.open("resume");
  release.resolve();
  await next.check(null);
  assert.equal(next.home.inspect(chat).spend.pending[0]?.attemptId, attempt!.attemptId);
  assert.equal(await next.initiative.run(next.approve(f.wake("never"))), "blocked");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.side, []);
});

test("a lost chat receipt during a specialist blocks review without discarding confirmed work", async t => {
  const f = await setup(t);
  const release = Promise.withResolvers<Receipt>();
  f.helper.reply = () => release.promise;
  f.chat.reply = async () => { throw new Error("Receipt lost"); };
  const { home, approve, initiative, check, feed } = await f.open();
  const run = approve(f.assisted("interrupted"));
  const work = initiative.run(run);
  const chat = initial(home);
  assert.equal(await home.drive(chat), "waiting");
  assert.equal(f.calls.length, 1);
  assert.equal(home.inspect(chat).spend.pending.length, 2);
  release.resolve(report);
  assert.equal(await work, "blocked");
  assert.equal(f.side.length, 1);
  const { spend, attempts } = home.inspect(chat);
  assert.deepEqual(spend.pending, attempts);
  assert.equal(spend.dayMicros, BigInt(attempts[0]!.maxMicros + report.micros));
  assert.equal(initiative.inspect(run).attemptId, null);
  assert.equal(feed.lastId(), 3);
  await check(null);
});

test("a Pi script stopped during invocation can fail synchronously without losing its reservation", async t => {
  const f = await setup(t);
  const { home, initiative, approve, check } = await f.open();
  const chat = initial(home);
  let stop: Promise<boolean> | undefined;
  f.chat.reply = () => {
    stop = home.stop(chat);
    throw new Error("Interrupted during invocation");
  };
  assert.equal(await home.drive(chat), "stopped");
  assert.equal(await stop, true);
  assert.equal(home.inspect(chat).attempts[0]?.status, "unresolved");
  assert.equal(await initiative.run(approve(f.wake("never"))), "blocked");
  await check(null);
  assert.deepEqual(f.side, []);
});

for (const input of ["text", "voice"] as const) {
  test("stopping a shared " + input + " turn keeps the gateway busy until the provider returns", async t => {
    const f = await setup(t);
    const release = Promise.withResolvers<void>();
    f.chat.reply = () => release.promise;
    const { home, check, close } = await f.open("create", input === "voice");
    const gateway = homeGateway(home, alpha);
    const command = { type: "message.send", input, clientId: "first", text: "Hello" } as const;
    assert.equal(gateway.admit(command), "accepted");
    await f.chat.started.promise;
    const id = home.events(0)[0]!.runId;
    const stopping = gateway.handler.stopRun(id);
    await f.chat.aborted.promise;
    try {
      await check(0);
      assert.equal(gateway.admit(command), "duplicate");
      assert.equal(gateway.admit({ ...command, clientId: "second" }), "conflict");
      assert.equal(gateway.events.lastId(), 2);
      assert.equal(home.inspect(id).attempts[0]?.status, "dispatched");
    } finally {
      release.resolve();
      await stopping;
    }
    assert.equal(await stopping, true);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(gateway.events.readSince(0).map(event => event.type), ["message.created", "run.updated", "run.updated"]);
    await close();
  });
}

test("closing from a delivery observer stops further callbacks but preserves the committed outcome", async t => {
  const f = await setup(t);
  const first = await f.open();
  const reader = Initiative.deliveries(first.initiative, identity.owner, identity.bot, first.store);
  const late = t.mock.fn();
  let closed: Promise<void> | undefined;
  reader.subscribe(() => { closed = first.close(); });
  reader.subscribe(late);
  const id = first.approve(f.wake("close-after-delivery"));
  assert.equal(await first.initiative.run(id), "quiet");
  assert.ok(closed);
  await closed;
  assert.equal(late.mock.callCount(), 0);
  const next = await f.open("resume");
  assert.equal(await next.initiative.run(id), "quiet");
  assert.equal(next.feed.lastId(), 1);
  await next.check(quiet.micros);
  assert.equal(f.side.length, 1);
});

for (const duringInvoke of [false, true]) {
  const timing = duringInvoke ? "during invoke" : "in the same tick as the receipt";
  test("closing " + timing + " preserves the uncertain wake hold across reopen", { timeout: 10_000 }, async t => {
    const f = await setup(t);
    const first = await f.open();
    const id = first.approve(duringInvoke ? f.assisted("reviewed") : f.wake("pending"));
    if (duringInvoke) {
      let closing: Promise<void> | undefined;
      f.adapter.reply = () => {
        closing = first.initiative.close();
        return Promise.resolve(message);
      };
      assert.equal(await first.initiative.run(id), "stopped");
      assert.ok(closing);
      await closing;
      await first.close();
    } else {
      const release = Promise.withResolvers<Receipt>();
      f.adapter.reply = () => release.promise;
      const work = first.initiative.run(id);
      assert.equal(f.side.length, 1);
      const closing = first.close();
      release.resolve(message);
      await closing;
      assert.equal(await work, "stopped");
    }
    const next = await f.open("resume");
    assert.equal(next.feed.lastId(), 0);
    const chat = initial(next.home);
    const { spend } = next.home.inspect(chat);
    assert.equal(spend.pending.length, 1);
    const [hold] = spend.pending;
    assert.ok(hold);
    assert.equal(hold.runId, id);
    assert.equal(hold.attemptId, f.side.at(-1)?.attempt);
    assert.equal(hold.attemptId, next.initiative.inspect(id).attemptId);
    assert.equal(hold.status, "unresolved");
    assert.equal(hold.actualMicros, null);
    assert.equal(hold.maxMicros, 1500);
    const total = BigInt(1500 + (duringInvoke ? report.micros : 0));
    assert.equal(spend.dayMicros, total);
    assert.equal(spend.monthMicros, total);
    await next.check(null);
    assert.equal(await next.initiative.run(id), "stopped");
    assert.deepEqual(next.initiative.events(), []);
    assert.equal(await next.home.drive(chat), "waiting");
    assert.equal(await next.initiative.run(next.approve(f.wake("late"))), "blocked");
    assert.deepEqual(next.home.inspect(chat).spend, spend);
    assert.equal(next.feed.lastId(), 3);
    assert.equal(f.side.length, duringInvoke ? 2 : 1);
    assert.deepEqual(f.calls, []);
  });
}
