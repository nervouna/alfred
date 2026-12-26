import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { LocalRequest } from "../turn/runtime.ts";
import { issuer, listen } from "./loopback.ts";

const directory = mkdtempSync(join(tmpdir(), "access-"));
const workspace = join(directory, "workspace");
process.env.ALFRED_STATE_DIR = join(directory, "state");
process.env.ALFRED_WORKSPACE = workspace;
after(() => {
  rmSync(directory, { recursive: true, force: true });
  assert.equal(existsSync(directory), false);
});

const { EventSchema, LiveEventSchema } = await import("../../api/schema.ts");
const { startApi } = await import("../../api/server.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, command, model, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");

const write = { type: "message.send", ...command };
const caughtUp = "event: caught-up\ndata: {}";

function barrier() {
  const controller = new AbortController();
  return {
    release() { controller.abort(); },
    async wait() {
      if (controller.signal.aborted) return;
      await once(controller.signal, "abort", { signal: AbortSignal.timeout(15_000) });
    },
  };
}

function eventData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new Error("Invalid event data");
  }
}

function transcript() {
  const stored: string[] = [];
  const ids: number[] = [];
  const terminal: string[] = [];
  let text = "";
  let deltas = 0;
  async function read(stream: { next(): Promise<string> }, type: string, runId?: string) {
    let block = await stream.next();
    const prefix = "event: message.delta\ndata: ";
    while (block.startsWith(prefix)) {
      const parsed = LiveEventSchema.safeParse(eventData(block.slice(prefix.length)));
      assert.ok(parsed.success && parsed.data.type === "message.delta");
      assert.ok(runId && parsed.data.data.runId === runId);
      text += parsed.data.data.text;
      deltas++;
      block = await stream.next();
    }
    const data = block.split("\ndata: ")[1];
    assert.ok(data);
    const parsed = EventSchema.safeParse(eventData(data));
    assert.ok(parsed.success);
    const event = parsed.data;
    assert.equal(event.type, type);
    assert.ok(block === "id: " + event.id + "\nevent: " + type + "\ndata: " + JSON.stringify(event));
    stored.push(block);
    ids.push(event.id);
    if (event.type === "run.updated" && event.data.status !== "running") terminal.push(event.data.status);
    return event;
  }
  return { stored, ids, terminal, read, live: () => ({ text, deltas }) };
}

test("one paired app recovers an interrupted HTTPS turn on the other path and stops the next", { timeout: 60_000 }, async (t) => {
  mkdirSync(join(workspace, "notes"), { recursive: true });
  const socket = join(directory, "api.sock");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const computer = devices.createDevice("scratch", "computer");
  const trigger = devices.createDevice("trigger", "trigger");
  const access = new ComputerAccess({ events: new EventLog(join(directory, "grants.jsonl")) });
  assert.ok(access.record({ botId: "alfred", computerId: computer.id, computerName: "scratch", profile: "operate" }));
  const hub = new JobHub();
  const jobs = t.mock.method(hub, "run");
  const parked = barrier();
  const disconnected = barrier();
  const running = barrier();
  let aborts = 0;
  const calls: LocalRequest[] = [];
  const script = model(computer.id, calls);
  const runtime = piRuntime(async (input, signal) => {
    if (calls.length < 2) return script(input, signal);
    calls.push(input);
    running.release();
    await once(signal, "abort", { signal: AbortSignal.timeout(15_000) });
    aborts++;
    return { kind: "answer", text: "Too late." };
  }, async () => {
    parked.release();
    await disconnected.wait();
  });
  const home = new TurnHome({
    directory, token: owner.token, policy, runCapMicros: 20_000, runtime,
    computer: { id: computer.id, unlocked: () => true, hub },
  });
  let closeApi: (() => Promise<void>) | undefined;
  t.after(async () => {
    disconnected.release();
    hub.close();
    await closeApi?.();
    await home.close();
    assert.equal(existsSync(socket), false);
  });
  const gateway = homeGateway(home, alpha);
  const admissions: string[] = [];
  closeApi = await startApi({
    socket, ...gateway, pageSize: 1,
    async admit(input) {
      const result = gateway.admit(input);
      admissions.push(result);
      if (admissions.length === 1) await disconnected.wait();
      return result;
    },
  });
  const identity = issuer();
  const options = { workspace, devices, apiSocket: socket, appDeviceId: owner.id };
  const streams = new Set<ServerResponse>();
  const local = await listen(t, directory, createHandler(options));
  const remote = await listen(t, directory, createHandler({ ...options, access: identity.verifier, streams }));
  assert.notEqual(local.port, remote.port);
  const nearby = local.client(owner.token);
  const away = remote.client(owner.token, identity.assertion);
  await remote.client(owner.token).refused(write, 403);
  await remote.client(owner.token, identity.other).refused(write, 403);
  for (const [path, assertion] of [[local, undefined], [remote, identity.assertion]] as const) {
    await path.client("unpaired", assertion).refused(write, 401);
    for (const device of [other, trigger, computer]) await path.client(device.token, assertion).refused(write, 403);
  }
  assert.equal(admissions.length, 0);
  const ms: Record<string, number> = {};
  const elapsed = (start: number) => Number((performance.now() - start).toFixed(2));
  const view = transcript();
  const first = await away.stream();
  assert.ok(await first.next() === caughtUp);
  const sent = performance.now();
  const lost = away.post(write, 202).then(() => false, (error) => error.code === "ECONNRESET");
  const inbound = await view.read(first, "message.created");
  assert.ok(inbound.type === "message.created" && inbound.data.clientId === write.clientId);
  assert.ok(inbound.data.direction === "in" && inbound.data.text === write.text);
  const started = await view.read(first, "run.updated");
  assert.ok(started.type === "run.updated" && started.data.status === "running");
  const runId = started.data.id;
  assert.equal(inbound.data.runId, runId);
  ms.remoteAdmission = elapsed(sent);
  await parked.wait();
  assert.equal(home.inspect(runId).operation?.outcome, "waiting");
  assert.equal(streams.size, 1);
  const closed = once([...streams][0]!, "close", { signal: AbortSignal.timeout(5000) });
  const dropped = assert.rejects(first.next(), { code: "ECONNRESET" });
  const cut = performance.now();
  remote.interrupt();
  assert.ok(await lost);
  await dropped;
  ms.disconnect = elapsed(cut);
  await closed;
  assert.equal(streams.size, 0);
  disconnected.release();
  await nearby.post(write, 200, { accepted: false, duplicate: true });
  await nearby.post({ ...write, text: "Changed" }, 409);
  assert.deepEqual(admissions, ["accepted", "duplicate", "conflict"]);
  const reconnect = performance.now();
  const resumed = await nearby.stream(started.id);
  const question = await view.read(resumed, "question.asked");
  assert.ok(await resumed.next() === caughtUp);
  ms.reconnect = elapsed(reconnect);
  assert.ok(question.type === "question.asked" && question.data.runId === runId);
  const [card] = question.data.questions;
  assert.ok(card && card.options[1]?.label === "不要");
  const answers = { [card.question]: card.options[1].label };
  const tap = { type: "question.answer", questionId: question.data.id, answers };
  assert.equal(calls.length, 1);
  const decision = performance.now();
  await nearby.post(tap, 202, { answered: true });
  remote.restore();
  await away.post(tap, 404);
  const answered = await view.read(resumed, "question.answered");
  assert.ok(answered.type === "question.answered" && answered.data.id === tap.questionId);
  assert.ok(answered.data.runId === runId && answered.data.answers[card.question] === card.options[1].label);
  const final = await view.read(resumed, "message.created", runId);
  assert.ok(final.type === "message.created" && final.data.direction === "out" && final.data.runId === runId);
  assert.ok(final.data.text === "No change." && view.live().text === final.data.text);
  const done = await view.read(resumed, "run.updated");
  ms.settle = elapsed(decision);
  assert.ok(done.type === "run.updated" && done.data.id === runId && done.data.status === "done");
  assert.equal(calls.length, 2);
  assert.deepEqual(home.inspect(runId).devices, { submit: owner.id, answer: owner.id });
  const facts = home.events(0);
  assert.deepEqual(facts.map((fact) => fact.kind), ["accepted", "claimed", "waiting", "resumed", "progress", "done"]);
  assert.ok(facts.every((fact) => fact.runId === runId));

  const next = { ...write, clientId: "second", text: "Wait here." };
  await away.post(next, 202, { accepted: true });
  const incoming = await view.read(resumed, "message.created");
  assert.ok(incoming.type === "message.created" && incoming.data.clientId === next.clientId);
  const active = await view.read(resumed, "run.updated");
  assert.ok(active.type === "run.updated" && active.data.status === "running");
  assert.equal(active.data.id, incoming.data.runId);
  await running.wait();
  assert.equal(aborts, 0);
  const stop = performance.now();
  await nearby.post({ type: "run.stop", runId: active.data.id }, 202, { stopped: true });
  const stopped = await view.read(resumed, "run.updated");
  ms.stopSettle = elapsed(stop);
  assert.ok(stopped.type === "run.updated" && stopped.data.id === active.data.id && stopped.data.status === "stopped");
  assert.equal(aborts, 1);
  assert.equal(calls.length, 3);
  assert.equal(jobs.mock.callCount(), 0);
  resumed.close();

  const replay = performance.now();
  const clean = await away.stream();
  const history: string[] = [];
  for (let block = await clean.next(); block !== caughtUp; block = await clean.next()) history.push(block);
  ms.replay = elapsed(replay);
  clean.close();
  const duplicates = view.ids.length - new Set(view.ids).size;
  const gaps = view.ids.filter((id, i) => id !== i + 1).length;
  assert.equal(gaps, 0);
  assert.equal(duplicates, 0);
  assert.equal(history.length, 9);
  assert.ok(history.every((block, i) => block === view.stored[i]), "Committed replay differs from live history");
  assert.deepEqual(view.terminal, ["done", "stopped"]);
  assert.deepEqual(nearby.counts, { commands: 4, streams: 1, reconnects: 1, disconnects: 0 });
  assert.deepEqual(away.counts, { commands: 3, streams: 2, reconnects: 0, disconnects: 1 });
  assert.equal(nearby.roundTrips.length, 4);
  assert.equal(away.roundTrips.length, 2);
  t.diagnostic(JSON.stringify({
    loopbackMs: ms, local: nearby.counts, remote: away.counts,
    localRoundTripMs: nearby.roundTrips, remoteRoundTripMs: away.roundTrips,
    submissions: admissions.length, settled: view.terminal.length, replayed: history.length, gaps, duplicates,
    deltas: view.live().deltas, providerCalls: calls.length, aborts, jobs: jobs.mock.callCount(),
  }));
  devices.revokeDevice(owner.id);
  await nearby.refused(write, 401);
  await away.refused(write, 401);
  assert.deepEqual(admissions, ["accepted", "duplicate", "conflict", "accepted"]);
});
