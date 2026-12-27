import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import type { Event, PushRegistration } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { ApnsResult } from "../../workbench/apns.ts";
import type { Sender } from "../../workbench/push.ts";
import type { LocalRequest } from "../turn/runtime.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "notify-"));
const workspace = join(root, "workspace");
mkdirSync(workspace, { mode: 0o700 });
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = workspace;
after(() => rmSync(root, { recursive: true, force: true }));

const { EventSchema, UploadResultSchema } = await import("../../api/schema.ts");
const { startApi } = await import("../../api/server.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { FakeRunner } = await import("../../computers/fake-runner.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { readJson } = await import("../../store.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { runPushDispatcher, startPush } = await import("../../workbench/push.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, command, content, messages, model, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { HomeUploads } = await import("../uploads/index.ts");

export const write = { type: "message.send", ...command };
export const preview = "好".repeat(99) + "🍊";
export const reply = preview + "Extra text";

async function until(ready: () => boolean, label: string) {
  const end = performance.now() + 10_000;
  while (!ready()) {
    if (performance.now() >= end) assert.fail("Timed out waiting for " + label);
    await setImmediate();
  }
}

export async function scratch(t: TestContext) {
  const directory = mkdtempSync(join(root, "h-"));
  const socket = join(directory, "api.sock");
  const deviceDir = join(directory, "devices");
  process.env.ALFRED_WORKBENCH_STATE = deviceDir;
  const devices = new DeviceStore(deviceDir);
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("scratch", "computer");
  const access = new ComputerAccess({ events: new EventLog(join(directory, "grants.jsonl")) });
  assert.ok(access.record({ botId: "alfred", computerId: computer.id, computerName: "scratch", profile: "operate" }));
  const hub = new JobHub();
  const jobs = t.mock.method(hub, "run");
  const calls: LocalRequest[] = [];
  const script = model(computer.id, calls);
  const runtime = piRuntime((input, signal) => {
    const last = messages(input).at(-1);
    if (last?.role === "toolResult" || last?.content === command.text) return script(input, signal);
    calls.push(input);
    return { kind: "answer", text: reply };
  });
  const home = new TurnHome({
    directory, token: owner.token, policy, runCapMicros: 20_000, runtime,
    computer: { id: computer.id, unlocked: () => true, hub },
  });
  const uploads = new HomeUploads({ directory, workspace, home });
  const gateway = homeGateway(home, alpha);
  const history: Event[] = [];
  const detach = gateway.events.subscribe(event => {
    if ("id" in event) history.push(event);
  });
  const deltas: string[] = [];
  let listeners = 0;
  const events: ApiEvents = {
    lastId: () => gateway.events.lastId(),
    readSince: (after, limit) => gateway.events.readSince(after, limit),
    subscribe(listener) {
      listeners++;
      const remove = gateway.events.subscribe(event => {
        if (event.type === "message.delta") deltas.push(event.data.text);
        listener(event);
      });
      return () => {
        remove();
        listeners--;
      };
    },
  };
  const streams = new Set<ServerResponse>();
  const server = createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id, streams }));
  let closeApi: (() => Promise<void>) | undefined;
  let runner: InstanceType<typeof FakeRunner> | undefined;
  let dispatcher: { controller: AbortController; done: Promise<void> } | undefined;
  let pending: { payload: object; target: string; answer: (result: ApnsResult) => void } | undefined;
  const attempts: number[] = [];
  const tokens = [owner.token, computer.token];
  let registration: PushRegistration;
  const cursorFile = join(deviceDir, "push-cursor.json");
  const cursor = () => readJson<{ lastEventId: number }>(cursorFile)?.lastEventId;

  async function stop() {
    if (!dispatcher) return;
    dispatcher.controller.abort();
    pending?.answer({ status: 0 });
    await dispatcher.done;
    dispatcher = undefined;
    await until(() => listeners === 0, "dispatcher disconnect");
  }

  t.after(async () => {
    try {
      await stop();
    } finally {
      detach();
      runner?.drop();
      hub.close();
      const closed = once(server, "close", { signal: AbortSignal.timeout(5000) });
      server.close();
      server.closeAllConnections();
      await Promise.all([closed, closeApi?.()]);
      uploads.close();
      await home.close();
      await until(() => streams.size === 0 && listeners === 0, "all streams to close");
      assert.equal(server.listening, false);
      assert.equal(existsSync(socket), false);
    }
  });
  closeApi = await startApi({ socket, ...gateway, events, computers: hub, uploads, pageSize: 1 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(5000) });
  const address = server.address();
  assert.ok(address && typeof address === "object" && address.address === "127.0.0.1");
  const url = "http://127.0.0.1:" + address.port + "/api/";
  runner = new FakeRunner({ url, token: computer.token });
  assert.equal(await runner.connect(), 200);
  assert.equal((await runner.report([])).status, 200);

  const headers = (token: string) => ({ Authorization: "Bearer " + token });
  async function post(body: object, status: number, path = "commands", token = owner.token) {
    const response = await fetch(url + path, {
      method: "POST", signal: AbortSignal.timeout(10_000), body: JSON.stringify(body),
      headers: { ...headers(token), "Content-Type": "application/json" },
    });
    await response.body?.cancel();
    assert.equal(response.status, status);
  }

  async function register() {
    registration = { token: randomBytes(32).toString("hex"), app: "ios", environment: "development" };
    tokens.push(registration.token);
    await post(registration, 403, "push", computer.token);
    await post(registration, 204, "push");
    assert.ok(isDeepStrictEqual(devices.authenticate(owner.token)?.push, registration));
    assert.ok(!devices.authenticate(computer.token)?.push);
  }

  async function revoke() {
    new DeviceStore(deviceDir).revokeDevice(owner.id);
    await post(registration, 401, "push");
    await post(write, 401);
    assert.ok(devices.list().some(device => device.id === owner.id && device.revokedAt && device.push));
  }

  async function upload() {
    const response = await fetch(url + "uploads?name=note.txt", {
      method: "POST", signal: AbortSignal.timeout(10_000), headers: headers(owner.token), body: "PRIVATE-attachment",
    });
    assert.equal(response.status, 201);
    const { file } = UploadResultSchema.parse(await response.json());
    assert.ok(uploads.lookup("owner", owner.id, file)?.content.equals(Buffer.from("PRIVATE-attachment")));
    await post({ ...write, clientId: "attached", files: [file] }, 400);
  }

  async function replay(after: number) {
    const before = listeners;
    const response = await fetch(url + "events", {
      signal: AbortSignal.timeout(10_000), headers: { ...headers(owner.token), "Last-Event-ID": String(after) },
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const caughtUp = "event: caught-up\ndata: {}\n\n";
    let wire = "";
    try {
      while (!wire.includes(caughtUp)) {
        const part = await reader.read();
        assert.ok(!part.done);
        wire += part.value;
      }
    } finally {
      await reader.cancel();
      await until(() => listeners === before, "viewer disconnect");
    }
    const frames = history.slice(after).map(e => "id: " + e.id + "\nevent: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n");
    assert.ok(wire === ": ping\n\n" + frames.join("") + caughtUp, "Unexpected viewer replay");
    const blocks = wire.split("\n\n").filter(block => block.startsWith("id: "));
    return blocks.map(block => EventSchema.parse(JSON.parse(block.split("\ndata: ")[1]!)));
  }

  async function committed(after: number, types: Event["type"][]) {
    await until(() => history.length >= after + types.length, "event " + (after + types.length));
    const events = history.slice(after);
    assert.deepEqual(events.map(e => e.type), types);
    assert.deepEqual(events.map(e => e.id), types.map((_, index) => after + index + 1));
    return events;
  }

  async function exchange(clientId: string) {
    const after = history.length;
    await post({ type: "message.send", clientId, text: "PRIVATE-request" }, 202);
    const [incoming, active, outgoing, end] = await committed(after, ["message.created", "run.updated", "message.created", "run.updated"]);
    assert.ok(incoming?.type === "message.created" && incoming.data.direction === "in" && incoming.data.clientId === clientId);
    const runId = incoming.data.runId;
    assert.ok(active?.type === "run.updated" && active.data.status === "running" && active.data.id === runId);
    assert.ok(outgoing?.type === "message.created" && outgoing.data.direction === "out" && outgoing.data.runId === runId);
    assert.ok(end?.type === "run.updated" && end.data.status === "done" && end.data.id === runId);
    return outgoing;
  }

  async function start() {
    assert.ok(!dispatcher && !pending);
    const controller = new AbortController();
    const apns: Sender = {
      async send(to, payload) {
        const raw = JSON.stringify(payload);
        const privateData = tokens.some(token => raw.includes(token)) || raw.includes("PRIVATE-");
        const safe = privateData ? {} : structuredClone(payload);
        const target = isDeepStrictEqual(to, registration) ? owner.id : "unexpected registration";
        const event = "eventId" in safe ? safe.eventId : undefined;
        attempts.push(typeof event === "number" ? event : -1);
        if (controller.signal.aborted || pending) return { status: 0 };
        const result = Promise.withResolvers<ApnsResult>();
        pending = { payload: safe, target, answer: result.resolve };
        return result.promise;
      },
    };
    const done = runPushDispatcher({ socket, cursorFile, devices, apns, signal: controller.signal });
    dispatcher = { controller, done };
    await until(() => listeners === 1, "dispatcher subscription");
  }

  async function checkpoint(id: number) {
    await until(() => (cursor() ?? -1) >= id || !!pending, "push cursor " + id);
    assert.deepEqual(readJson(cursorFile), { lastEventId: id });
    assert.ok(!pending);
  }

  const sending = () => until(() => !!pending, "sender");
  async function attempt(event: Event, body: string, result: ApnsResult) {
    await sending();
    assert.ok(pending && (event.type === "message.created" || event.type === "question.asked"));
    assert.equal(cursor(), event.id - 1);
    assert.equal(pending.target, owner.id);
    assert.deepEqual(pending.payload, {
      aps: { alert: { title: "Alfred", body }, sound: "default", "thread-id": "chat" },
      eventId: event.id, runId: event.data.runId,
    });
    pending.answer(result);
    pending = undefined;
  }

  async function finishWrite() {
    assert.ok(runner);
    const id = await runner.nextJob();
    const result = await runner.post([FakeRunner.output(id, "PRIVATE-output"), FakeRunner.exit(id)]);
    assert.equal(result.status, 200);
    assert.equal(runner.of("exec").length, 1);
  }

  await register();
  return {
    home, ownerId: owner.id, attempts, deltas, cursor, start, stop, checkpoint, sending, attempt,
    post, exchange, committed, replay, register, revoke, upload, finishWrite,
    receipt: "Recorded " + Buffer.byteLength(content) + " bytes.",
    calls: () => calls.length, jobs: () => jobs.mock.callCount(),
    registered: () => !!devices.authenticate(owner.token)?.push,
    unconfigured: () => startPush({}, devices),
  };
}
