import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { request, streamEvents } from "../../api/client.ts";
import { EventSchema, MessageSendSchema, type Event } from "../../api/schema.ts";
import type { Choice } from "../models/index.ts";
import type { HomeOptions, SteeringTarget } from "../turn/index.ts";
import type { LocalRequest, LocalScript } from "../turn/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "dictation-"));
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = join(root, "workspace");
after(() => rmSync(root, { recursive: true, force: true }));

const { startApi } = await import("../../api/server.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { log } = await import("../../log.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { alpha, beta, messages, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { homeGateway } = await import("./index.ts");

function fixture(name: string) {
  return JSON.parse(readFileSync(join(import.meta.dirname, "../../../fixtures/api", name + ".json"), "utf8"));
}

const spoken = MessageSendSchema.parse(fixture("commands/message-send-voice"));
const unicode = { ...spoken, clientId: "second", text: "  春天的 cafe\u0301 ☕\n还开着吗？  " };
const typed = { type: "message.send", clientId: "third", text: "And tomorrow?" } as const;
const answer = "One short answer.";
const timeout = () => AbortSignal.timeout(12_000);

function scratch(t: TestContext, reply: LocalScript = () => ({ kind: "answer", text: answer })) {
  const directory = mkdtempSync(join(root, "home-"));
  const socket = join(directory, "api.sock");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("computer", "computer");
  const calls: LocalRequest[] = [];
  const targets = new Map<string, SteeringTarget>();
  const hub = new JobHub();
  t.after(() => hub.close());

  async function open(options: Partial<HomeOptions> = {}, choice: Choice = alpha) {
    const runtime = piRuntime((input, signal) => {
      calls.push(input);
      return reply(input, signal);
    });
    const home = new TurnHome({
      directory, token: owner.token, policy, runCapMicros: 20_000, runtime, dictation: true,
      computer: { id: computer.id, unlocked: () => false, hub }, ...options,
    });
    const drive = t.mock.method(home, "drive");
    const server = createServer(createHandler({ workspace: directory, devices, apiSocket: socket, appDeviceId: owner.id }));
    let closeApi: (() => Promise<void>) | undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await closeApi?.();
      await home.close();
    }
    t.after(close);
    const gateway = homeGateway(home, choice, targets);
    const live: string[] = [];
    gateway.events.subscribe(event => {
      if (!("id" in event)) live.push(JSON.stringify(event));
    });
    closeApi = await startApi({ ...gateway, socket, pageSize: 1 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/commands";
    async function post(body: unknown, token = owner.token) {
      const res = await fetch(url, {
        method: "POST", signal: timeout(), body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Alfred-Device-Id": owner.id },
      });
      await res.body?.cancel();
      return res.status;
    }
    async function finish(state = "done") {
      const call = drive.mock.calls.at(-1);
      assert.ok(call?.result);
      assert.equal(await call.result, state);
      return call.arguments[0];
    }
    async function replay(after = 0) {
      const expected = gateway.events.readSince(after);
      const received: Event[] = [];
      for await (const frame of streamEvents(socket, { lastEventId: after, after: 999, signal: timeout() })) {
        const event = EventSchema.parse(JSON.parse(frame.data));
        assert.equal(frame.id, after + received.length + 1);
        assert.equal(frame.id, event.id);
        assert.equal(frame.type, event.type);
        assert.equal(frame.data, JSON.stringify(event));
        received.push(event);
        if (received.length === expected.length) break;
      }
      assert.deepEqual(received, expected);
      return received;
    }
    return { home, server, live, post, finish, replay, close };
  }
  return { directory, socket, devices, owner, computer, calls, targets, hub, open };
}

test("only the inbound message records dictation, including after a lost ack and fresh Pi restart", async t => {
  const f = scratch(t);
  const g = await f.open();
  g.server.once("request", (_req, res) => {
    res.end = () => {
      res.destroy();
      return res;
    };
  });
  await assert.rejects(g.post(spoken), /fetch failed/);
  const id = await g.finish();
  assert.deepEqual(g.home.request(id), { ...spoken, botId: "alfred" });
  assert.equal(g.home.submit(spoken, beta).status, "conflict");
  assert.deepEqual(await Promise.all([
    g.post(spoken), g.post({ ...spoken, botId: "alfred" }), g.post({ ...spoken, text: "changed" }),
    g.post({ ...spoken, input: "text" }), g.post({ ...spoken, input: undefined }),
  ]), [200, 200, 409, 409, 409]);
  const first = await g.replay();
  assert.deepEqual(first.map(event => event.type), ["message.created", "run.updated", "message.created", "run.updated"]);
  const [inbound, , outbound, done] = first;
  const original = EventSchema.parse(fixture("events/message-created-app-in-voice"));
  assert.ok(inbound?.type === "message.created" && outbound?.type === "message.created" && done?.type === "run.updated");
  assert.deepEqual(inbound.data, { ...original.data, id: "in-" + id, at: inbound.at, runId: id });
  assert.equal(outbound.data.text, answer);
  assert.equal(done.data.status, "done");
  const audit = g.home.inspect(id);
  assert.deepEqual(audit.devices, { submit: f.owner.id });
  assert.deepEqual(audit.model?.choice, alpha);
  assert.deepEqual(audit.attempts.map(attempt => attempt?.status), ["settled"]);
  assert.ok(audit.spend.runMicros > 0n);
  assert.equal(done.data.costUsd, Number(audit.spend.runMicros) / 1_000_000);
  assert.ok(g.live.length > 0);
  assert.doesNotMatch(g.live.join(""), /"input"|"voice"/);
  assert.equal(f.calls.length, 1);
  await g.close();

  const next = await f.open();
  assert.equal(await next.post(spoken), 200);
  assert.deepEqual(await next.replay(), first);
  assert.deepEqual(await next.replay(1), first.slice(1));
  assert.equal(await next.post(unicode), 202);
  const second = await next.finish();
  assert.equal(next.home.request(second).text, unicode.text);
  assert.equal(await next.post(typed), 202);
  await next.finish();
  assert.equal(await next.post({ ...typed, input: "text" }), 200);
  assert.equal(await next.post({ ...typed, input: "voice" }), 409);
  const all = await next.replay();
  assert.equal(all.length, 12);
  assert.deepEqual(all.filter(event => "input" in event.data).map(event => event.id), [1, 5]);
  const secondMessage = all[4];
  assert.ok(secondMessage?.type === "message.created" && secondMessage.data.input === "voice");
  assert.deepEqual(Buffer.from(secondMessage.data.text), Buffer.from(unicode.text));
  assert.deepEqual(f.calls.map(call => messages(call).at(-1)?.content), [spoken.text, unicode.text, typed.text]);
  assert.doesNotMatch(JSON.stringify(f.calls), /"voice"/);
  const plain = scratch(t);
  const control = await plain.open({ dictation: undefined });
  for (const command of [spoken, unicode, typed]) {
    assert.equal(await control.post({ ...command, input: undefined }), 202);
    await control.finish();
  }
  assert.equal(JSON.stringify(f.calls), JSON.stringify(plain.calls));
  await next.close();
  const reopened = await f.open();
  assert.deepEqual(await reopened.replay(), all);
  assert.equal(f.calls.length, 3);
});

test("dictation requires explicit host permission, the paired app and a plain, unreserved command", async t => {
  const f = scratch(t);
  const disabled = await f.open({ dictation: undefined });
  assert.equal(await disabled.post(spoken), 400);
  assert.equal(disabled.home.submit(spoken, alpha).status, "unsupported");
  await disabled.close();
  const g = await f.open();
  assert.equal((await request(f.socket, "POST", "/commands", spoken)).status, 403);
  for (const device of [f.computer, f.devices.createDevice("trigger", "trigger"), f.devices.createDevice("other")]) {
    assert.equal(await g.post(spoken, device.token), 403);
  }
  assert.equal(await g.post(fixture("invalid-commands/message-send-input-unknown")), 400);
  assert.equal(await g.post({ ...spoken, botId: "another" }), 503);
  for (const extra of [
    { text: "  /model opus" }, { text: "/stop" }, { text: "Bearer synthetic" }, { text: f.owner.token },
    { text: "a\0b" }, { text: "\ud800" }, { clientId: f.computer.token }, { role: "primary" },
    { dictation: true }, { model: beta.model }, { tools: ["Read"] },
  ]) assert.equal(await g.post({ ...spoken, ...extra }), 400);
  assert.equal(g.home.submit(spoken).status, "unsupported");
  assert.equal(g.home.submit({ ...spoken, files: [{ path: "inbox/a.txt", kind: "file" }] }, alpha).status, "unsupported");
  f.targets.set(spoken.clientId, { runId: "target", position: 1 });
  assert.equal(await g.post(spoken), 400);
  assert.deepEqual(g.home.events(0), []);
  f.devices.revokeDevice(f.owner.id);
  assert.equal(await g.post(spoken), 401);
  assert.equal(f.calls.length, 0);
});

test("a selection cannot turn a transcript into a read or a search", async t => {
  const f = scratch(t);
  const read = await f.open({ note: {
    current: () => ({
      actor: "main", workspace: f.directory, runId: "target", deviceId: f.owner.id, file_path: "notes/test.md",
      provider: alpha.provider, model: alpha.model,
    }),
    review: () => true,
  } });
  assert.equal(await read.post(spoken), 400);
  assert.deepEqual(read.home.events(0), []);
  await read.close();
  const search = await f.open({ search: {
    approved: {
      clientId: spoken.clientId, text: spoken.text, query: spoken.text, domains: ["park.example"],
      sources: [{ title: "Park", url: "https://park.example/times" }],
    },
    current: () => undefined, review: () => false,
  } });
  assert.equal(await search.post(spoken), 400);
  assert.deepEqual(search.home.events(0), []);
  assert.equal(f.calls.length, 0);
});

test("dictation cannot bypass the disclosure or spend limit", async t => {
  const f = scratch(t);
  const denied = await f.open({}, { ...alpha, disclose: ["tool"] });
  assert.equal(await denied.post(spoken), 400);
  assert.deepEqual(denied.home.events(0), []);
  await denied.close();
  const capped = await f.open({ runCapMicros: 1 });
  assert.equal(await capped.post(spoken), 202);
  const id = await capped.finish("waiting");
  assert.equal(capped.home.inspect(id).spend.runMicros, 0n);
  assert.equal(f.calls.length, 0);
  assert.equal(await capped.post({ type: "run.stop", runId: id }), 202);
});

test("dictation cannot confirm an earlier typed request or use its computer grant", async t => {
  const write: LocalScript = () => ({
    kind: "write", input: { computer: f.computer.id, path: "notes/save.md", content: "test" },
  });
  const f = scratch(t, write);
  const access = new ComputerAccess({ events: new EventLog(join(f.directory, "grants.jsonl")) });
  assert.ok(access.record({ botId: "alfred", computerId: f.computer.id, computerName: "scratch", profile: "operate" }));
  const computer = { id: f.computer.id, hub: f.hub, unlocked: () => true };
  const first = await f.open({ dictation: undefined, computer });
  assert.equal(await first.post(typed), 202);
  const runId = await first.finish("waiting");
  const card = first.home.inspect(runId).card;
  assert.ok(card);
  const before = await first.replay();
  await first.close();
  const g = await f.open({ computer });
  assert.deepEqual(await g.replay(), before);
  assert.equal(await g.post({ ...typed, input: "text" }), 200);
  assert.equal(await g.post({ ...spoken, text: card.options[0]!.label }), 409);
  assert.deepEqual(g.home.inspect(runId).card, card);
  assert.equal(g.home.inspect(runId).operation?.outcome, "waiting");
  assert.equal(await g.post({ type: "run.stop", runId }), 202);
  assert.equal(await g.post(unicode), 202);
  const tool = await g.finish("waiting");
  assert.equal(g.home.inspect(tool).operation, undefined);
  assert.equal(f.calls.length, 2);
  assert.equal(g.home.events(0).some(event => event.kind === "done"), false);
});

test("a lost submit audit can only be repaired for the original grant, owner and destination", async t => {
  const f = scratch(t);
  const logs: string[] = [];
  for (const level of ["debug", "info", "warn", "error"] as const) {
    t.mock.method(log, level, (line: string) => { logs.push(line); });
  }
  const g = await f.open();
  const db = new DatabaseSync(join(f.directory, "core.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    assert.equal(await g.post(spoken), 500);
  } finally {
    db.close();
  }
  const [accepted] = g.home.events(0);
  assert.ok(accepted?.kind === "accepted");
  assert.equal(g.home.request(accepted.runId).input, "voice");
  assert.equal(await g.post({ ...spoken, input: undefined }), 409);
  assert.equal(await g.post({ ...spoken, text: "changed" }), 409);
  assert.equal(await g.post(unicode), 409);
  assert.throws(() => homeGateway(g.home, beta), /Destination/);
  assert.throws(() => homeGateway(g.home, { ...alpha, disclose: ["text"] }), /Destination/);
  assert.equal(g.home.inspect(accepted.runId).model, undefined);
  assert.equal(f.calls.length, 0);
  await g.close();
  const next = await f.open();
  assert.equal(await next.post(spoken), 200);
  assert.equal(await next.finish(), accepted.runId);
  assert.deepEqual(next.home.events(0).map(event => event.kind), ["accepted", "claimed", "done"]);
  assert.equal(f.calls.length, 1);
  assert.equal(logs.some(line => line.includes(f.owner.token) || line.includes(spoken.text)), false);
});

for (const change of ["disabled", "other app", "missing route", "changed route", "changed origin"]) {
  test("a pending dictated request cannot fall back on restart with " + change, async t => {
    const f = scratch(t);
    const g = await f.open();
    const admission = g.home.submit(spoken, alpha);
    assert.equal(admission.status, "accepted");
    await g.close();
    const db = new DatabaseSync(join(f.directory, "commands.sqlite"));
    try {
      if (change === "missing route") db.exec("DELETE FROM gateway_routes");
      if (change === "changed route") db.exec("UPDATE gateway_routes SET route = json_set(route, '$.digest', 'changed')");
      if (change === "changed origin") db.exec("UPDATE journal_commands SET intent = json_set(intent, '$.input', 'text')");
    } finally {
      db.close();
    }
    const options: Partial<HomeOptions> = {};
    if (change === "disabled") options.dictation = false;
    if (change === "other app") options.token = f.devices.createDevice("other").token;
    await assert.rejects(f.open(options), /Destination|Dictation/);
    assert.equal(f.calls.length, 0);
  });
}

for (const change of ["missing route", "revoked app"]) {
  test("a late response after " + change + " cannot stream or settle as an answer", async t => {
    const reply: LocalScript = () => {
      if (change === "revoked app") f.devices.revokeDevice(f.owner.id);
      else {
        const db = new DatabaseSync(join(f.directory, "commands.sqlite"));
        try {
          db.exec("DELETE FROM gateway_routes");
        } finally {
          db.close();
        }
      }
      return { kind: "answer", text: "Late" };
    };
    const f = scratch(t, reply);
    const g = await f.open();
    assert.equal(await g.post(spoken), 202);
    await g.finish("waiting");
    assert.deepEqual(g.live, []);
    assert.equal(await g.post(spoken), change === "revoked app" ? 401 : 409);
    await g.close();
    await assert.rejects(f.open(), /Destination|Paired owner/);
    assert.equal(f.calls.length, 1);
  });
}

test("a late answer cannot revive a stopped transcript or a busy submission", { timeout: 15_000 }, async t => {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const f = scratch(t, async (_, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return { kind: "answer", text: "Late" };
  });
  const g = await f.open();
  assert.equal(await g.post(unicode), 202);
  await started.promise;
  const runId = g.home.events(0)[0]!.runId;
  assert.equal(await g.post({ ...spoken, text: "确认" }), 409);
  const stop = g.post({ type: "run.stop", runId });
  await aborted.promise;
  assert.equal(await g.post(unicode), 200);
  assert.equal(await g.post(typed), 409);
  release.resolve();
  assert.equal(await stop, 202);
  const stopped = await g.replay();
  assert.deepEqual(stopped.map(event => event.type), ["message.created", "run.updated", "run.updated"]);
  assert.equal(g.home.inspect(runId).state, "stopped");
  assert.deepEqual(g.live, []);
  await g.close();
  const again = await f.open();
  assert.equal(await again.post(unicode), 200);
  assert.deepEqual(await again.replay(), stopped);
  assert.equal(f.calls.length, 1);
});
