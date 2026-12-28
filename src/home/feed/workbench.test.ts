import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { request } from "../../api/client.ts";
import { EventSchema, LiveEventSchema, SettingsDetailSchema, type Event } from "../../api/schema.ts";
import type { DirectDecision, DirectHost, DirectMessage } from "../turn/direct.ts";
import type { LocalScript } from "../turn/runtime.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "feed-"));
const workspace = join(root, "workspace");
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = workspace;
mkdirSync(join(workspace, "inbox"), { recursive: true, mode: 0o700 });
after(() => rmSync(root, { recursive: true, force: true }));

const { envSettings } = await import("../../agent/config.ts");
const { startApi } = await import("../../api/server.ts");
const { BotStore } = await import("../../bots/store.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { settingsCommands } = await import("../../settings/commands.ts");
const { SettingsStore } = await import("../../settings/store.ts");
const { SPEECH_VOICE, SPEECH_VOICES } = await import("../../speech.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { Budget } = await import("../budget/index.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, beta, messages, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { AppFeed } = await import("./index.ts");

const timeout = () => AbortSignal.timeout(15_000);
const update = { type: "settings.update", speechVoice: SPEECH_VOICES[1]!.id };
const reset = { type: "settings.update", reset: ["speechVoice"] };
const chat = ["message.created", "run.updated", "message.created", "run.updated"];

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(root, "home-"));
  const socket = join(directory, "api.sock");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const trigger = devices.createDevice("trigger", "trigger");
  const computer = devices.createDevice("computer", "computer");
  const calls: unknown[] = [];
  const errors: Error[] = [];
  const setModel = t.mock.fn(async () => { throw new Error("Unexpected model switch"); });

  async function open(mode: "create" | "resume", direct?: DirectHost, main?: LocalScript) {
    const hub = new JobHub();
    const runtime = piRuntime((input, signal) => {
      calls.push(messages(input).at(-1)?.content);
      if (main) return main(input, signal);
      return { kind: "answer", text: "Answer " + calls.length };
    });
    const home = new TurnHome({
      directory, token: owner.token, policy, runtime, direct, runCapMicros: 20_000,
      computer: { id: computer.id, hub, unlocked: () => !!main },
    });
    const server = createServer(createHandler({ workspace, devices, appDeviceId: owner.id, apiSocket: socket }));
    let closeApi: (() => Promise<void>) | undefined;
    let feed: InstanceType<typeof AppFeed> | undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeApi?.();
      feed?.close();
      hub.close();
      await home.close();
    }
    t.after(close);
    const gateway = homeGateway(home, alpha, undefined, direct && { direct: true });
    const changes = new EventLog(join(directory, "changes.jsonl"));
    const tier = { provider: "local", sonnet: "A", opus: "B", haiku: "C" };
    const store = new SettingsStore({
      events: changes, env: () => envSettings({ ALFRED_IDEAS_AT: "" }), models: () => ({ chat: tier, tasks: tier }),
    });
    const settings = settingsCommands(store, { setModel });
    feed = new AppFeed({
      database: join(directory, "feed.sqlite"), mode, binding: { owner: owner.id, home: "turns", store: "changes" },
      home: gateway.events, store: changes, onError: error => { errors.push(error); },
    });
    closeApi = await startApi({ socket, ...gateway, events: feed, settings, pageSize: 1 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";

    function api(path: string, body?: unknown, token = owner.token, headers = {}) {
      return fetch(url + path, {
        method: body ? "POST" : "GET", signal: timeout(), body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      });
    }

    async function voice(command: unknown, expected: string) {
      const result = await api("commands", command);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { settings: store.get() });
      const detail = await api("settings");
      assert.equal(detail.status, 200);
      const current = SettingsDetailSchema.parse(await detail.json());
      assert.deepEqual(current.settings, store.get());
      assert.equal(current.settings.speechVoice, expected);
      assert.equal(current.spentTodayUsd, 0);
      assert.equal(current.spentMonthUsd, 0);
      return current.settings;
    }

    async function stream(after = 0) {
      const response = await api("events?after=999", undefined, owner.token, { "Last-Event-ID": String(after) });
      assert.equal(response.status, 200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      const deltas: string[] = [];
      async function read(end: "backlog" | "turn" | "claimed" | "stopped" | "card" | "pending") {
        const stored: Event[] = [];
        for (;;) {
          while (!pending.includes("\n\n")) {
            const part = await reader.read();
            assert.ok(!part.done);
            pending += part.value;
          }
          const at = pending.indexOf("\n\n");
          const block = pending.slice(0, at);
          pending = pending.slice(at + 2);
          if (block === ": ping") continue;
          if (block === "event: caught-up\ndata: {}") {
            assert.equal(end, "backlog");
            return stored;
          }
          assert.doesNotMatch(block, /PRIVATE-/);
          const raw = JSON.parse(block.slice(block.indexOf("data: ") + 6));
          if (!block.startsWith("id: ")) {
            const live = LiveEventSchema.parse(raw);
            assert.equal(end, "turn");
            assert.equal(live.type, "message.delta");
            assert.deepEqual(raw, live);
            assert.equal(block, "event: message.delta\ndata: " + JSON.stringify(live));
            deltas.push(live.data.text);
            continue;
          }
          const event = EventSchema.parse(raw);
          assert.equal(block, "id: " + event.id + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event));
          stored.push(event);
          if (end === "card" && event.type === "question.asked") return stored;
          if (end === "claimed" && event.type === "run.updated" && event.data.status === "running") return stored;
          if (end === "pending" && event.type === "run.updated" && event.data.title.startsWith("Pending: ")) return stored;
          if (end === "stopped" && event.type === "run.updated" && event.data.status === "stopped") return stored;
          if (end === "turn" && event.type === "run.updated" && event.data.status === "done") return stored;
        }
      }
      return { read, deltas, stop: () => reader.cancel() };
    }

    async function replay(after = 0) {
      const client = await stream(after);
      try {
        return await client.read("backlog");
      } finally {
        await client.stop();
      }
    }

    async function send(text: string) {
      const result = await api("commands", { type: "message.send", text, clientId: text });
      await result.body?.cancel();
      assert.equal(result.status, 202);
    }
    async function post(body: unknown, status: number, expected?: unknown) {
      const result = await api("commands", body);
      const actual = await result.json();
      assert.equal(result.status, status, JSON.stringify(actual));
      if (expected) assert.deepEqual(actual, expected);
    }
    return { api, voice, stream, replay, send, changes, deliveries: gateway.events, close, home, post };
  }

  return { devices, owner, other, computer, trigger, calls, setModel, errors, open, socket, directory };
}

test("one paired stream orders both Pi chats around one effective voice change across restart", async (t) => {
  const f = fixture(t);
  const first = await f.open("create");
  for (const device of [f.other, f.computer, f.trigger]) {
    for (const path of ["events", "settings", "commands"]) {
      const result = await first.api(path, path === "commands" ? update : undefined, device.token, { "Alfred-Device-Id": f.owner.id });
      await result.body?.cancel();
      assert.equal(result.status, 403);
    }
  }
  const client = await first.stream();
  let live: Event[];
  try {
    assert.deepEqual(await client.read("backlog"), []);
    await first.send("First");
    live = await client.read("turn");
    const changed = await first.voice(update, update.speechVoice);
    assert.deepEqual(await first.voice(update, update.speechVoice), changed);
    assert.equal(first.changes.lastId(), 1);
    assert.deepEqual(first.changes.readSince(0)[0]?.data, changed);
    await first.send("Second");
    live.push(...await client.read("turn"));
  } finally {
    await client.stop();
  }
  const replay = await first.replay();
  assert.equal(replay.length, 9);
  assert.deepEqual(replay.map(event => event.type), [...chat, "settings.updated", ...chat]);
  const home = first.deliveries.readSince(0);
  assert.equal(home.length, 8);
  const original = [...home.slice(0, 4), ...first.changes.readSince(0), ...home.slice(4)];
  assert.deepEqual(replay, original.map((event, index) => ({ ...event, id: index + 1 })));
  assert.deepEqual(live, replay);
  assert.equal(client.deltas.join(""), "Answer 1Answer 2");
  assert.deepEqual(await first.replay(4), replay.slice(4));
  assert.deepEqual(await first.replay(5), replay.slice(5));
  await first.close();

  const second = await f.open("resume");
  assert.deepEqual(await second.replay(), replay);
  assert.deepEqual(await second.replay(4), replay.slice(4));
  const restored = await second.voice(reset, SPEECH_VOICE);
  assert.deepEqual(restored.overridden, []);
  const tail = second.changes.readSince(1);
  assert.equal(tail.length, 1);
  assert.deepEqual(await second.replay(9), [{ ...tail[0], id: 10 }]);
  const health = await request(f.socket, "GET", "/health", undefined, { signal: timeout() });
  assert.deepEqual(JSON.parse(health.body), { ok: true, lastEventId: 10 });
  f.devices.revokeDevice(f.owner.id);
  const denied = await second.api("events");
  await denied.body?.cancel();
  assert.equal(denied.status, 401);
  assert.deepEqual(f.calls, ["First", "Second"]);
  assert.equal(f.setModel.mock.callCount(), 0);
  assert.deepEqual(f.errors, []);
});

const primary = { type: "message.send", clientId: "primary", text: "Main question" } as const;
const walk = { type: "message.send", clientId: "walk", botId: "guide", text: "Which path?" } as const;
const retry = { accepted: false, duplicate: true };

function paired(t: TestContext, reply: LocalScript) {
  const f = fixture(t);
  const events = new EventLog(join(f.directory, "bots.jsonl"));
  const store = new BotStore({ file: join(f.directory, "bots.json"), events, now: policy.now });
  const bot = store.create({
    id: walk.botId, name: "Guide", description: "Local guide", instructions: "PRIVATE-walk",
    model: "haiku", runBudgetUsd: 0.002, tools: [],
  });
  const decisions = new Map<string, DirectDecision>();
  const choice = { ...beta, disclose: ["text"] } as const;
  const calls: unknown[] = [];
  const direct: DirectHost = {
    store, botId: bot.id, tier: bot.model, choice, current: id => decisions.get(id),
    script(request, signal) {
      calls.push(messages(request).at(-1)?.content);
      return reply(request, signal);
    },
  };
  function approve(command: Omit<DirectMessage, "input"> = walk) {
    const decision: DirectDecision = {
      command: { ...command, input: "text" }, bot, choice, principal: "owner", origin: "paired-app",
      deviceId: f.owner.id, role: "primary", actor: "main", attended: true, scope: "direct-text",
    };
    decisions.set(command.clientId, decision);
    return decision;
  }
  return { ...f, direct, approve, decisions, guideCalls: calls };
}

function deferred(t: TestContext, text: string) {
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finish = () => release.resolve();
  t.after(finish);
  const script: LocalScript = async (_, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    entered.resolve();
    await release.promise;
    return { kind: "answer", text };
  };
  return { script, finish, entered: entered.promise, aborted: aborted.promise };
}

function admission(events: Event[], command: typeof primary | typeof walk | DirectMessage) {
  const [inbound, started] = events;
  assert.ok(inbound?.type === "message.created" && started?.type === "run.updated");
  const runId = started.data.id;
  const speaker = "botId" in command ? { botId: command.botId } : {};
  assert.deepEqual(inbound.data, {
    ...speaker, id: "in-" + runId, runId, channel: "app", direction: "in", text: command.text,
    clientId: command.clientId, at: inbound.at, files: [],
  });
  assert.deepEqual(started.data, {
    ...speaker, id: runId, startedAt: inbound.at, kind: "task", status: "running", title: command.text, costUsd: 0, files: [],
  });
  return started.data;
}

test("paired primary and guide turns keep one ordered cursor through a stop, late completion and restart", { timeout: 30_000 }, async t => {
  const main = deferred(t, "Main response");
  const late = deferred(t, "PRIVATE-late");
  const f = paired(t, (input, signal) => {
    if (messages(input).at(-1)?.content === walk.text) return { kind: "answer", text: "Go east." };
    return late.script(input, signal);
  });
  f.approve();
  const later = f.approve({ ...walk, clientId: "pause", text: "One more" }).command;
  const first = await f.open("create", f.direct, main.script);
  const client = await first.stream();
  assert.deepEqual(await client.read("backlog"), []);
  await first.post(primary, 202, { accepted: true });
  const live = await client.read("claimed");
  const primaryRun = admission(live, primary);
  await main.entered;
  await first.post(walk, 202, { accepted: true });
  const guide = await client.read("turn");
  live.push(...guide);
  const guideRun = admission(guide, walk);
  const settled = first.home.direct!.inspect(guideRun.id);
  assert.equal(settled.attempt?.status, "settled");
  assert.deepEqual(guide[2]?.data, {
    id: "out-" + guideRun.id, botId: walk.botId, channel: "app", direction: "out", runId: guideRun.id,
    text: "Go east.", files: [], at: guide[2]?.at,
  });
  assert.deepEqual(guide[3]?.data, {
    ...guideRun, status: "done", endedAt: guide[2]?.at, model: beta.model, costUsd: settled.attempt!.actualMicros! / 1_000_000,
  });
  await first.post({ ...walk, input: "text" }, 200, retry);
  await first.post({ ...walk, text: "Changed" }, 409);
  await first.post({ ...primary, clientId: walk.clientId }, 409);
  await first.post({ ...walk, clientId: primary.clientId }, 409);
  const change = first.changes.append("document.removed", { id: "r4f7ma" });
  assert.ok(change);
  await first.post(later, 202, { accepted: true });
  const next = await client.read("claimed");
  live.push(...next);
  assert.deepEqual(next[0], { ...change, id: 7 });
  const lateRun = admission(next.slice(1), later);
  await late.entered;
  assert.equal(first.home.inspect(primaryRun.id).spend.pending.length, 2);
  const stop = { type: "run.stop", runId: lateRun.id };
  const stopping = first.post(stop, 202, { stopped: true });
  await late.aborted;
  await first.post(later, 200, retry);
  await first.post(stop, 404);
  assert.deepEqual(await first.replay(), live);
  assert.equal(first.home.inspect(primaryRun.id).state, "running");
  late.finish();
  await stopping;
  await first.post(stop, 404);
  const stopped = await client.read("stopped");
  live.push(...stopped);
  const { charge, attempt } = first.home.direct!.inspect(lateRun.id);
  assert.ok(charge && attempt);
  assert.deepEqual(charge, {
    model: beta.model, micros: attempt.actualMicros ?? attempt.maxMicros, unresolved: attempt.status === "unresolved",
  });
  assert.deepEqual(stopped[0]?.data, {
    ...lateRun, status: "stopped", endedAt: stopped[0]?.at, model: beta.model, costUsd: charge.micros / 1_000_000,
    ...(charge.unresolved && { error: "Unresolved model charge" }),
  });
  assert.deepEqual(client.deltas, []);
  await client.stop();
  const resumed = await first.stream(8);
  assert.deepEqual(await resumed.read("backlog"), live.slice(8));
  main.finish();
  const last = await resumed.read("turn");
  live.push(...last);
  assert.equal(resumed.deltas.join(""), "Main response");
  await resumed.stop();
  const { spend, attempts } = first.home.inspect(primaryRun.id);
  assert.equal(attempts.length, 1);
  assert.deepEqual(last[0]?.data, {
    id: "out-" + primaryRun.id, runId: primaryRun.id, channel: "app", direction: "out",
    text: "Main response", files: [], at: last[0]?.at,
  });
  assert.deepEqual(last[1]?.data, {
    ...primaryRun, status: "done", endedAt: last[0]?.at, model: alpha.model, costUsd: attempts[0]!.actualMicros! / 1_000_000,
  });
  assert.deepEqual(live.map(event => event.type), [
    ...chat.slice(0, 2), ...chat, "document.removed", ...chat.slice(0, 2), "run.updated", ...chat.slice(2),
  ]);
  assert.deepEqual(live.map(event => event.id), live.map((_, index) => index + 1));
  assert.deepEqual(await first.replay(), live);
  await first.close();
  const second = await f.open("resume", f.direct);
  for (const body of [{ ...primary, botId: "alfred" }, walk, later]) await second.post(body, 200, retry);
  for (let cursor = 0; cursor <= live.length; cursor++) {
    assert.deepEqual(await second.replay(cursor), live.slice(cursor));
  }
  assert.deepEqual(second.home.inspect(primaryRun.id).spend, spend);
  assert.deepEqual(second.home.direct!.inspect(lateRun.id).charge, charge);
  assert.deepEqual(f.calls, [primary.text]);
  assert.deepEqual(f.guideCalls, [walk.text, later.text]);
  assert.deepEqual(f.errors, []);
});

test("only the selected bot, live decision and paired app can start a direct text turn", async t => {
  const f = paired(t, () => ({ kind: "answer", text: "Unexpected" }));
  const off = await f.open("create");
  await off.post(walk, 503, { error: "bots are not available" });
  await off.close();
  const g = await f.open("resume", f.direct);
  assert.equal((await request(f.socket, "POST", "/commands", walk, { signal: timeout() })).status, 403);
  for (const device of [f.other, f.computer, f.trigger]) {
    const response = await g.api("commands", walk, device.token, { "Alfred-Device-Id": f.owner.id });
    await response.body?.cancel();
    assert.equal(response.status, 403);
  }
  await g.post({ ...walk, botId: "absent" }, 404, { error: "no bot absent" });
  await g.post({
    type: "task.create", botId: walk.botId, title: "Guide", brief: "Find the way",
    schedule: { kind: "daily", time: "08:00" }, model: "haiku", budgetUsd: 1,
  }, 503, { error: "tasks are not available" });
  await g.post(walk, 400, { error: "unsupported message" });
  const grant = f.approve();
  writeFileSync(join(workspace, "inbox/path.txt"), "Path");
  for (const extra of [
    { input: "voice" }, { files: [{ path: "inbox/path.txt" }] }, { text: "/stop" }, { text: f.owner.token },
    { text: "Something else" }, { actor: "helper" },
  ]) await g.post({ ...walk, ...extra }, 400);
  grant.deviceId = f.other.id;
  await g.post(walk, 400);
  f.approve();
  f.direct.store.update(walk.botId, { instructions: "Changed" });
  await g.post(walk, 400);
  assert.deepEqual(await g.replay(), []);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.guideCalls, []);
  assert.deepEqual(f.errors, []);
});

test("a missing guide receipt and its stop preserve the primary confirmation across restart", { timeout: 30_000 }, async t => {
  const f = paired(t, () => { throw new Error("PRIVATE-provider"); });
  const access = new ComputerAccess({ events: new EventLog(join(f.directory, "grants.jsonl")) });
  assert.ok(access.record({ botId: "alfred", computerId: f.computer.id, computerName: "scratch", profile: "operate" }));
  f.approve();
  const first = await f.open("create", f.direct, () => ({
    kind: "write", input: { computer: f.computer.id, path: "notes/route.md", content: "East" },
  }));
  const client = await first.stream();
  assert.deepEqual(await client.read("backlog"), []);
  await first.post({ ...primary, botId: "alfred" }, 202);
  const live = await client.read("card");
  const card = live.at(-1);
  assert.ok(card?.type === "question.asked");
  await first.post(walk, 202);
  const pending = await client.read("pending");
  const run = admission(pending, walk);
  live.push(...pending);
  assert.equal(pending.length, 3);
  assert.ok(pending[2]?.type === "run.updated" && pending[2].data.botId === walk.botId);
  await first.post({ type: "run.stop", runId: run.id }, 202);
  live.push(...await client.read("stopped"));
  const unknown = first.home.direct!.inspect(run.id).attempt!;
  assert.equal(unknown.status, "unresolved");
  assert.equal(live.length, 7);
  assert.deepEqual(live[6]?.data, {
    ...run, status: "stopped", endedAt: live[6]?.at, model: beta.model,
    costUsd: unknown.maxMicros / 1_000_000, error: "Unresolved model charge",
  });
  assert.deepEqual(first.deliveries.question(card.data.id)?.card, card.data.questions[0]);
  await client.stop();
  await first.close();
  const core = new DatabaseSync(join(f.directory, "core.sqlite"));
  try {
    assert.equal(new Budget(core, policy).reconcile(unknown, 1), "settled");
  } finally {
    core.close();
  }
  const next = await f.open("resume", f.direct);
  assert.deepEqual(await next.replay(), live);
  await next.post(walk, 200, retry);
  assert.deepEqual(next.deliveries.question(card.data.id)?.card, card.data.questions[0]);
  await next.post({ type: "run.stop", runId: card.data.runId }, 202);
  const tail = await next.replay(7);
  assert.deepEqual(tail.map(event => event.type), ["question.answered", "run.updated"]);
  assert.deepEqual(tail[0]?.data, { id: card.data.id, runId: card.data.runId, answers: {}, cancelled: true });
  assert.deepEqual(f.calls, [primary.text]);
  assert.deepEqual(f.guideCalls, [walk.text]);
  assert.deepEqual(f.errors, []);
});

for (const [fault, file, sql] of [
  ["missing binding", "core", "DELETE FROM direct_turns"],
  ["changed command", "commands", "UPDATE journal_commands SET intent = json_set(intent, '$.text', 'Changed')"],
  ["renumbered fact", "commands", "UPDATE journal_events SET id = 10 WHERE id = 2"],
] as const) {
  test("combined deliveries refuse a " + fault + " before replay or model work", async t => {
    const f = paired(t, () => ({ kind: "answer", text: "East" }));
    f.approve();
    const g = await f.open("create", f.direct);
    const stream = await g.stream();
    await stream.read("backlog");
    await g.post(walk, 202);
    assert.equal((await stream.read("turn")).length, 4);
    await stream.stop();
    await g.close();
    const db = new DatabaseSync(join(f.directory, file + ".sqlite"));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    await assert.rejects(f.open("resume", f.direct));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.guideCalls, [walk.text]);
  });
}

for (const order of ["primary", "guide", "primary replies"] as const) {
  const outcome = order === "primary replies" ? "the primary replies" : "the " + order + " stop finishes first";
  test("paired cancellation holds the first stopped cursor when " + outcome, { timeout: 30_000 }, async t => {
    const main = deferred(t, "Main response");
    const guide = deferred(t, "PRIVATE-late");
    const f = paired(t, guide.script);
    f.approve();
    const g = await f.open("create", f.direct, main.script);
    const stream = await g.stream();
    assert.deepEqual(await stream.read("backlog"), []);
    await g.post(primary, 202);
    const mainRun = admission(await stream.read("claimed"), primary);
    await main.entered;
    await g.post(walk, 202);
    const other = admission(await stream.read("claimed"), walk);
    await guide.entered;
    const a = { ...main, stop: { type: "run.stop", runId: mainRun.id } };
    const b = { ...guide, stop: { type: "run.stop", runId: other.id } };
    const [first, second] = order === "guide" ? [a, b] as const : [b, a] as const;
    const waiting = g.post(first.stop, 202, { stopped: true });
    await first.aborted;
    if (order === "primary replies") {
      const emitted = Promise.withResolvers<void>();
      const detach = g.home.subscribe((id, text) => {
        if (id === mainRun.id && text) emitted.resolve();
      });
      main.finish();
      await emitted.promise;
      detach();
    } else {
      const stopping = g.post(second.stop, 202, { stopped: true });
      await second.aborted;
      await g.post(second.stop, 404);
      second.finish();
      await stopping;
    }
    await g.post(first.stop, 404);
    assert.deepEqual(await g.replay(4), []);
    first.finish();
    await waiting;
    const live = await stream.read(order === "primary replies" ? "turn" : "stopped");
    if (order !== "primary replies") live.push(...await stream.read("stopped"));
    assert.equal(stream.deltas.join(""), order === "primary replies" ? "Main response" : "");
    await stream.stop();
    assert.deepEqual(live.map(event => event.id), order === "primary replies" ? [5, 6, 7] : [5, 6]);
    const terminal = live.filter(event => event.type === "run.updated");
    assert.deepEqual(terminal.map(event => event.data.id), [first.stop.runId, second.stop.runId]);
    assert.deepEqual(terminal.map(event => event.data.status), ["stopped", order === "primary replies" ? "done" : "stopped"]);
    const owner = g.home.inspect(mainRun.id);
    const selected = g.home.direct!.inspect(other.id);
    for (const { data } of terminal) {
      const attempt = data.id === mainRun.id ? owner.attempts[0] : selected.attempt;
      assert.ok(attempt && ["settled", "unresolved"].includes(attempt.status));
      assert.equal(data.costUsd, (attempt.actualMicros ?? attempt.maxMicros) / 1_000_000);
      assert.equal(data.error, attempt.status === "unresolved" ? "Unresolved model charge" : undefined);
    }
    assert.deepEqual(await g.replay(4), live);
    assert.deepEqual(f.calls, [primary.text]);
    assert.deepEqual(f.guideCalls, [walk.text]);
    assert.deepEqual(f.errors, []);
  });
}

test("a throwing guide observer is detached without interrupting either direct dispatch", { timeout: 30_000 }, async t => {
  const f = paired(t, () => ({ kind: "answer", text: "Go east." }));
  const g = await f.open("create", f.direct);
  const observer = t.mock.fn(() => { throw new Error("PRIVATE-observer"); });
  g.home.direct!.subscribe(observer);
  for (const clientId of ["walk", "again"]) {
    const terminal = Promise.withResolvers<string>();
    const detach = g.deliveries.subscribe(event => {
      if (event.type === "run.updated" && event.data.status !== "running") terminal.resolve(event.data.status);
    });
    const message = f.approve({ ...walk, clientId }).command;
    await g.post(message, 202);
    assert.equal(await terminal.promise, "done");
    detach();
  }
  assert.equal(observer.mock.callCount(), 1);
  assert.deepEqual(f.guideCalls, [walk.text, walk.text]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.errors, []);
});
