import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { Event, Run } from "../../api/schema.ts";
import type { LocalRequest } from "../turn/runtime.ts";
import { openRunView } from "./index.ts";

const temp = realpathSync(tmpdir());
const directory = mkdtempSync(join(temp, "home-"));
const workspace = join(directory, "workspace");
const state = mkdtempSync(join(temp, "alfred-run-view-"));
after(() => {
  rmSync(directory, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});
mkdirSync(workspace, { mode: 0o700 });
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_WORKBENCH_STATE = join(directory, "devices");

const { EventSchema } = await import("../../api/schema.ts");
const { startApi } = await import("../../api/server.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, command, messages, model, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");

test("paired list and detail follow committed Pi headers through decisions, stops and replay", { timeout: 45_000 }, async (t) => {
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("scratch", "computer");
  const access = new ComputerAccess({ events: new EventLog(join(directory, "grants.jsonl")) });
  assert.ok(access.record({ botId: "alfred", computerId: computer.id, computerName: "scratch", profile: "operate" }));
  const calls: LocalRequest[] = [];
  const write = model(computer.id, calls);
  const runtime = piRuntime((input, signal) => {
    const text = messages(input).at(-1)?.content;
    if (text === command.text) return write(input, signal);
    calls.push(input);
    if (text === "Interrupt") throw new Error("Interrupted provider");
    return { kind: "answer", text: "PRIVATE-reply" };
  });
  const hub = new JobHub();
  const jobs = t.mock.method(hub, "run");
  const options = {
    directory, token: owner.token, policy, runtime, runCapMicros: 20_000,
    computer: { id: computer.id, unlocked: () => true, hub },
  };
  const home = new TurnHome(options);
  const socket = join(directory, "api.sock");
  const server = createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id }));
  let closeApi: (() => Promise<void>) | undefined;
  let detach: (() => void) | undefined;
  t.after(async () => {
    detach?.();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await closeApi?.();
    hub.close();
    await home.close();
  });
  const gateway = homeGateway(home, alpha);
  const view = openRunView(state, gateway.events);
  t.after(() => view.close());
  const snapshot = join(state, "workbench", "runs.jsonl");
  const committed: Event[] = [];
  const deltas: string[] = [];
  detach = gateway.events.subscribe(event => {
    if ("id" in event) committed.push(event);
    else if (event.type === "message.delta") deltas.push(event.data.text);
  });
  closeApi = await startApi({ socket, ...gateway, computers: hub, pageSize: 1 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(5000) });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/api/";
  const headers = { Authorization: "Bearer " + owner.token };

  async function post(body: object, status: number) {
    const response = await fetch(url + "commands", {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: { ...headers, "Content-Type": "application/json" },
    });
    await response.body?.cancel();
    assert.equal(response.status, status);
  }

  async function get(path: string, status = 200, token = owner.token) {
    const response = await fetch(url + path, {
      headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, status);
    return response.json();
  }

  async function compare(count: number) {
    const timeout = AbortSignal.timeout(10_000);
    while (committed.length < count) {
      timeout.throwIfAborted();
      await setImmediate();
    }
    await setImmediate();
    assert.equal(view.error, undefined);
    assert.equal(committed.length, count);
    const latest = new Map<string, Run>();
    for (const event of committed) {
      if (event.type === "run.updated") latest.set(event.data.id, event.data);
    }
    const runs = [...latest.values()].sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    assert.deepEqual(await get("runs"), { runs });
    for (const run of runs) assert.deepEqual(await get("runs/" + run.id), { run, steps: [] });
    return runs[0]!;
  }

  async function replay(after: number) {
    const response = await fetch(url + "events", {
      headers: { ...headers, "Last-Event-ID": String(after) }, signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let wire = "";
    try {
      while (!wire.includes("event: caught-up\n")) {
        const part = await reader.read();
        assert.ok(!part.done);
        wire += part.value;
      }
    } finally {
      await reader.cancel();
    }
    const frames = wire.split("\n\n").filter(frame => frame.startsWith("id: "));
    const events = frames.map(frame => EventSchema.parse(JSON.parse(frame.split("\ndata: ")[1]!)));
    assert.deepEqual(events, committed.slice(after));
  }

  await compare(0);
  await get("runs/abab23", 404);
  const send = { type: "message.send", clientId: "first", text: "Hello" };
  await post(send, 202);
  const done = await compare(4);
  assert.equal(done.status, "done");
  assert.equal(done.model, alpha.model);
  assert.ok(done.costUsd > 0);
  assert.equal(deltas.join(""), "PRIVATE-reply");
  await post(send, 200);
  await replay(2);
  await compare(4);

  await post({ type: "message.send", ...command }, 202);
  const waiting = await compare(7);
  const question = committed.at(-1);
  assert.ok(question?.type === "question.asked" && question.data.runId === waiting.id);
  assert.equal(waiting.status, "running");
  const previous = await get("runs");
  const foreign = join(state, "workbench", "foreign");
  writeFileSync(foreign, "unrelated");
  await post({ type: "run.stop", runId: waiting.id }, 202);
  await setImmediate();
  assert.ok(view.error);
  assert.deepEqual(await get("runs"), previous);
  assert.deepEqual(await get("runs/" + waiting.id), { run: waiting, steps: [] });
  assert.equal(readFileSync(foreign, "utf8"), "unrelated");
  unlinkSync(foreign);
  assert.ok(view.refresh());
  const stopped = await compare(9);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.id, waiting.id);

  await post({ type: "message.send", clientId: "last", text: "Interrupt" }, 202);
  const interrupted = await compare(12);
  assert.match(interrupted.title, /^Pending: /);
  await post({ type: "run.stop", runId: interrupted.id }, 202);
  const unresolved = await compare(13);
  assert.equal(unresolved.status, "stopped");
  assert.equal(unresolved.id, interrupted.id);
  assert.ok(unresolved.costUsd > 0);
  assert.match(unresolved.error ?? "", /unresolved/i);
  await replay(0);
  const original = readFileSync(snapshot, "utf8");
  assert.doesNotMatch(original, /PRIVATE-|question\.|operationId|clientId|costEstimated|modelTokens|device|steps|toolCalls/);
  assert.ok(!original.includes(owner.id) && !original.includes(computer.id));
  detach();
  view.close();
  await closeApi();
  closeApi = undefined;
  await home.close();
  await compare(13);
  assert.equal(readFileSync(snapshot, "utf8"), original);

  const archive = join(directory, "old");
  renameSync(state, archive);
  mkdirSync(state, { mode: 0o700 });
  const reopened = new TurnHome(options);
  try {
    const recovered = homeGateway(reopened, alpha);
    const facts = recovered.events.readSince(0);
    assert.deepEqual(facts, committed);
    const rebuilt = openRunView(state, recovered.events);
    try {
      assert.ok(rebuilt.refresh());
      assert.deepEqual(recovered.events.readSince(0), facts);
      assert.equal(readFileSync(snapshot, "utf8"), original);
    } finally {
      rebuilt.close();
    }
  } finally {
    await reopened.close();
  }
  await compare(13);
  assert.equal(readFileSync(join(archive, "workbench", "runs.jsonl"), "utf8"), original);
  const old = devices.createDevice("old");
  devices.revokeDevice(old.id);
  for (const path of ["runs", "runs/" + done.id]) {
    await get(path, 401, old.token);
    await get(path, 403, computer.token);
  }
  assert.equal(calls.length, 3);
  assert.equal(jobs.mock.callCount(), 0);
});
