import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { after, before, test } from "node:test";

import type { ApiOptions } from "../../api/server.ts";
import { issuer } from "../access/loopback.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "chat-")));
const workspace = join(root, "workspace");
const state = join(root, "state");
const paired = join(root, "paired");
const apiSocket = join(root, "api.sock");
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;

const { startApi } = await import("../../api/server.ts");
const { BotStore } = await import("../../bots/store.ts");
const { EventLog } = await import("../../events.ts");
const { writeJson } = await import("../../store.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { startWorkbench } = await import("../../workbench/server.ts");
const { isHomeApp, startHomeWorkbench } = await import("./transport.ts");

function fixture(path: string) {
  return JSON.parse(readFileSync(new URL("../../../fixtures/api/" + path + ".json", import.meta.url), "utf8"));
}

const identity = issuer();
const admin = new DeviceStore(paired);
const phone = admin.createDevice("phone");
const mac = admin.createDevice("Mac");
const computer = admin.createDevice("computer", "computer");
const trigger = admin.createDevice("trigger", "trigger");
const core = new DeviceStore(paired);
const devices = new DeviceStore(paired);
const options = { workspace, devices, apiSocket, access: identity.verifier, port: 0 };
const events = new EventLog();
const message = fixture("commands/message-send");
const archived = fixture("events/run-updated-done").data;
const log = join(state, "workbench", "runs.jsonl");
const admitted: object[] = [];
const stops: string[] = [];
const api: ApiOptions = {
  socket: apiSocket, events, appOnly: true,
  handler: {
    authorizeApp: id => isHomeApp(core, id),
    async submit() { assert.fail("Unexpected legacy admission"); },
    async stopRun(id) {
      stops.push(id);
      return true;
    },
    async answerQuestion() { return assert.fail("Unexpected question"); },
  },
  admit(command, deviceId) {
    admitted.push({ command, deviceId });
    return "accepted";
  },
};
let workbench: Awaited<ReturnType<typeof startHomeWorkbench>>;
let closeApi: (() => Promise<void>) | undefined;

before(async () => {
  mkdirSync(workspace);
  writeFileSync(join(workspace, "note.txt"), "saved note");
  writeFileSync(join(workspace, "ALFRED.md"), "carry forward");
  writeJson(join(state, "workbench", "settings.json"), fixture("responses/settings-detail").settings);
  writeFileSync(log, JSON.stringify({ ...archived, toolCalls: 1 }) + "\n");
  writeJson(join(state, "workbench", "bots.json"), { bots: [fixture("events/bot-updated").data] });
  writeJson(join(state, "workbench", "tasks.json"), {
    timeZone: "UTC", tasks: [fixture("events/task-updated-weekly-paused").data],
  });
  closeApi = await startApi({ ...api, bots: new BotStore({ events }) });
  workbench = await startHomeWorkbench(options);
});

after(async () => {
  await workbench?.close();
  await closeApi?.();
  rmSync(root, { recursive: true, force: true });
});

interface Input {
  token?: string;
  assertion?: string;
  body?: object;
  headers?: Record<string, string>;
  privateSocket?: true;
  port?: number;
}

function open(path: string, input: Input = {}) {
  const target = input.privateSocket ? { socketPath: apiSocket } : { host: "127.0.0.1", port: input.port ?? workbench.port };
  const auth = input.privateSocket ? {} : {
    Authorization: "Bearer " + (input.token ?? phone.token),
    "Cf-Access-Jwt-Assertion": input.assertion ?? identity.assertion,
  };
  const headers = { ...auth, "Content-Type": "application/json", ...input.headers };
  const method = input.body ? "POST" : "GET";
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ ...target, method, path, headers, agent: false, signal: AbortSignal.timeout(8000) }, resolve);
    req.once("error", reject);
    req.end(JSON.stringify(input.body));
  });
}

async function read(path: string, status: number, input?: Input) {
  const res = await open(path, input);
  assert.equal(res.statusCode, status, path);
  return text(res);
}

test("Home starts only on authenticated loopback with a private paired API", async () => {
  const tcp = { host: "127.0.0.1", port: 0 };
  const local = { workspace, devices, apiSocket, appOnly: true, tcp } as const;
  await assert.rejects(startWorkbench(local), /Access/);
  await assert.rejects(startWorkbench({ ...local, socket: join(root, "public.sock") }), /loopback/);
  await assert.rejects(startWorkbench({ ...local, tcp: { ...tcp, host: "0.0.0.0", access: options.access } }), /loopback/);
  await assert.rejects(startHomeWorkbench({ ...options, apiSocket: "relative" }), /private API socket/);
  await assert.rejects(startApi({ ...api, admit: undefined }), /paired admission/);
  await assert.rejects(startApi({ ...api, handler: { ...api.handler, authorizeApp: undefined } }), /paired admission/);
  await read("/", 404);
  await read("/api/ping", 403, { assertion: "" });
  await read("/api/ping", 403, { assertion: identity.other });
  await read("/api/ping", 401, { token: "unknown" });
  await read("/api/ping", 204);
});

test("the original read routes use migrated data and accept either paired app", async () => {
  const saved = readFileSync(admin.file);
  const routes = ["runs", "tasks", "ideas", "documents", "bots", "settings", "rules", "memories"];
  for (const route of routes) {
    const body = JSON.parse(await read("/api/" + route, 200, { token: mac.token }));
    if (route === "tasks") assert.deepEqual(body.tasks, [fixture("events/task-updated-weekly-paused").data]);
    if (route === "bots") assert.deepEqual(body.bots, [fixture("events/bot-updated").data]);
    if (route === "settings") assert.deepEqual(body.settings, fixture("responses/settings-detail").settings);
    if (route === "rules") assert.equal(body.text, "carry forward");
  }
  assert.equal(await read("/api/files/note.txt", 200), "saved note");
  assert.deepEqual(readFileSync(admin.file), saved);
});

test("live projections use the authenticated app and never overwrite or shadow archived runs", async t => {
  const saved = readFileSync(log);
  const run = {
    ...archived, id: "new234", startedAt: "2026-12-01T10:00:00.000Z", endedAt: "2026-12-01T10:01:00.000Z",
  };
  const step = { at: run.startedAt, tool: "read", detail: "note" };
  const callers: string[] = [];
  const detail = { run: { ...run, internal: "private" }, steps: [step] };
  let live = [detail];
  let spend = { settledTodayMicros: 125_000n, settledMonthMicros: 250_000n };
  const view = await startHomeWorkbench({
    ...options,
    readHomeSpend(id) {
      callers.push(id);
      return spend;
    },
    readHomeRuns(id) {
      callers.push(id);
      return live;
    },
  });
  t.after(view.close);
  const input = { port: view.port, token: mac.token, headers: { "Alfred-Device-Id": phone.id } };
  await read("/api/runs", 403, { ...input, token: trigger.token });
  await read("/api/settings", 403, { ...input, assertion: identity.other });
  assert.deepEqual(callers, []);
  const settings = JSON.parse(await read("/api/settings", 200, input));
  assert.equal(settings.spentTodayUsd, 0.125);
  assert.equal(settings.spentMonthUsd, 0.25);
  assert.deepEqual(JSON.parse(await read("/api/runs", 200, input)), { runs: [run, archived] });
  assert.deepEqual(JSON.parse(await read("/api/runs/" + run.id, 200, input)), { run, steps: [step] });
  assert.deepEqual(JSON.parse(await read("/api/runs/" + archived.id, 200, input)), { run: archived, steps: [] });
  assert.deepEqual(callers, [mac.id, mac.id, mac.id, mac.id]);
  spend = { ...spend, settledMonthMicros: 1n };
  await read("/api/settings", 503, input);
  live = [detail, detail];
  await read("/api/runs", 503, input);
  live = [{ ...detail, run: archived }];
  await read("/api/runs/" + archived.id, 503, input);
  live = [{ ...detail, run: { ...run, id: "invalid" } }];
  await read("/api/runs", 503, input);
  assert.deepEqual(readFileSync(log), saved);
});

test("the workbench derives the submitter from the paired app for text, dictation, bots and stops", async () => {
  const start = admitted.length;
  const headers = { "Alfred-Device-Id": computer.id, "Alfred-Device-Role": "trigger" };
  const voice = fixture("commands/message-send-voice");
  const bot = fixture("commands/message-send-bot");
  const stop = { ...message, clientId: "stop-chat", text: "/stop" };
  await read("/api/commands", 202, { body: message, headers });
  await read("/api/commands", 202, { body: voice, token: mac.token });
  await read("/api/commands", 202, { body: bot });
  await read("/api/commands", 404, { body: { ...bot, botId: "missing" } });
  await read("/api/commands", 202, { body: stop });
  await read("/api/commands", 202, { body: fixture("commands/run-stop") });
  assert.deepEqual(stops, ["k7m2qa"]);
  assert.deepEqual(admitted.slice(start), [
    { command: message, deviceId: phone.id }, { command: voice, deviceId: mac.id },
    { command: bot, deviceId: phone.id }, { command: stop, deviceId: phone.id },
  ]);
});

test("non-app roles, credential changes and actions outside chat never reach admission", async () => {
  const before = admitted.length;
  const saved = readFileSync(admin.file);
  for (const device of [computer, trigger]) {
    await read("/api/commands", 403, { token: device.token, body: fixture("commands/task-run") });
    await read("/api/commands", 403, { token: device.token, body: message });
    await read("/api/events", 403, { token: device.token });
    await read("/api/runner/stream", 403, { token: device.token });
  }
  const registration = { token: "a".repeat(64), environment: "production" };
  await read("/api/push", 503, { body: registration });
  await read("/api/uploads?name=file", 503, { body: message });
  await read("/api/speech/answer", 503);
  const headers = { "Alfred-Device-Id": phone.id };
  for (const name of ["message-send-files", "question-answer", "task-run", "settings-update", "memory-create"]) {
    const body = fixture("commands/" + name);
    await read("/api/commands", 400, { body });
    await read("/commands", 400, { privateSocket: true, body, headers });
  }
  await read("/api/commands", 400, { body: { ...message, text: "/new" } });
  await read("/uploads?name=file", 404, { privateSocket: true, body: message, headers });
  await read("/events", 403, { privateSocket: true });
  await read("/commands", 403, { privateSocket: true, body: message });
  await read("/commands", 403, { privateSocket: true, body: message, headers: { "Alfred-Device-Id": trigger.id } });
  assert.deepEqual(readFileSync(admin.file), saved);
  assert.equal(admitted.length, before);
});

test("both readers refuse a changed role, ambiguous pairing or unreadable device table", async () => {
  const original = admin.list();
  const row = original.find(device => device.id === phone.id);
  assert.ok(row);
  const others = original.filter(device => device.id !== row.id);
  try {
    for (const records of [
      [...others, { ...row, role: "computer" }],
      [...original, row],
      [...original, { ...row, id: "abc234" }],
    ]) {
      writeJson(admin.file, { devices: records });
      assert.ok(!isHomeApp(core, phone.id));
      await read("/api/ping", 403);
    }
    writeJson(admin.file, { devices: "unreadable" });
    await read("/api/ping", 401);
    assert.ok(!isHomeApp(core, phone.id));
  } finally {
    writeJson(admin.file, { devices: original });
  }
  await read("/api/ping", 204);
  assert.ok(isHomeApp(core, phone.id));
});

test("an authenticated event stream resumes at the app cursor and closes on revocation", async () => {
  const tablet = admin.createDevice("tablet");
  const input = fixture("events/message-created-app-in").data;
  assert.ok(events.append("message.created", input));
  assert.ok(events.append("message.created", { ...input, id: "second" }));
  const stream = await open("/api/events?after=0", { token: tablet.token, headers: { "Last-Event-ID": "1" } });
  assert.equal(stream.statusCode, 200);
  assert.equal(stream.headers["content-type"], "text/event-stream");
  const caughtUp = Promise.withResolvers<void>();
  let bytes = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    bytes += chunk;
    if (bytes.includes("event: caught-up\ndata: {}\n\n")) caughtUp.resolve();
  });
  const closed = new Promise<void>((resolve, reject) => {
    stream.once("close", resolve);
    stream.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") reject(error);
    });
  });
  await Promise.race([caughtUp.promise, closed]);
  assert.match(bytes, /^: ping\n\nid: 2\nevent: message.created/);
  assert.match(bytes, /"second"/);
  assert.match(bytes, /event: caught-up/);
  assert.ok(isHomeApp(core, tablet.id));
  admin.revokeDevice(tablet.id);
  assert.ok(!isHomeApp(core, tablet.id));
  assert.ok(events.append("message.created", { ...input, id: "withheld" }));
  await closed;
  assert.doesNotMatch(bytes, /withheld/);
  await read("/api/ping", 401, { token: tablet.token });
  await read("/commands", 403, { privateSocket: true, body: message, headers: { "Alfred-Device-Id": tablet.id } });
  await read("/api/ping", 204, { token: mac.token });
});
