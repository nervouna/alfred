import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, mock, test } from "node:test";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");

const { startApi } = await import("../api/server.ts");
const { FakeRunner } = await import("../computers/fake-runner.ts");
const { JobHub } = await import("../computers/hub.ts");
const { KEEP_ALIVE_MS, MAX_RESULTS_BYTES } = await import("../computers/protocol.ts");
const { log } = await import("../log.ts");
const { DeviceStore } = await import("./devices.ts");
const { createHandler } = await import("./server.ts");

const devices = new DeviceStore(path.join(tmp, "app"));
const app = devices.createDevice("phone");
const trigger = devices.createDevice("hook", "trigger");
const computer = devices.createDevice("laptop", "computer");
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const JSON_TYPE = { "Content-Type": "application/json" };

// --- A recording stand-in for Alfred's socket ----------------------------------------

interface Seen {
  method?: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}
const seen: Seen[] = [];
const recorder = http.createServer((req, res) => {
  seen.push({ method: req.method, url: req.url ?? "", headers: req.headers });
  req.resume();
  req.on("end", () => {
    const pathname = new URL(req.url ?? "/", "http://alfred").pathname;
    if (pathname === "/runner/stream") {
      // Held open, as Alfred's stream is, with a greeting as it opens.
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write('{"type":"hello","streamId":"s-1","keepAliveMs":15000}\n');
      return;
    }
    res.writeHead(pathname === "/events" ? 200 : 202, { "Content-Type": pathname === "/events" ? "text/event-stream" : "application/json" });
    if (pathname === "/events") return void res.write(": ping\n\n");
    res.end("{}");
  });
});
const recorderSocket = path.join(tmp, "rec.sock");
const realSocket = path.join(tmp, "real", "a.sock");
const hub = new JobHub();

const servers: http.Server[] = [];
let fake = ""; // the workbench in front of the recorder
let real = ""; // the workbench in front of Alfred's API with a hub
let down = ""; // the workbench with Alfred not running
let closeApi: () => Promise<void> = async () => {};

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

before(async () => {
  fs.mkdirSync(path.join(tmp, "workspace"), { recursive: true });
  await new Promise<void>((resolve) => recorder.listen(recorderSocket, resolve));
  servers.push(recorder);
  closeApi = await startApi({
    socket: realSocket,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
    events: { lastId: () => 0, readSince: () => [], subscribe: () => () => {} },
    computers: hub,
  });
  const workspace = path.join(tmp, "workspace");
  fake = await serve(createHandler({ workspace, devices, apiSocket: recorderSocket, revokeCheckMs: 50 }));
  real = await serve(createHandler({ workspace, devices, apiSocket: realSocket, revokeCheckMs: 50 }));
  down = await serve(createHandler({ workspace, devices, apiSocket: path.join(tmp, "nobody.sock") }));
});

after(async () => {
  hub.close();
  await closeApi();
  recorder.closeAllConnections();
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The status a POST gets when its body is sent without a declared length, `bytes` spaces in chunks. The answer comes while the body is still being sent, so a write may break after it. */
function statusOfChunked(url: string, headers: Record<string, string>, bytes: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ host: target.hostname, port: target.port, path: target.pathname, method: "POST", headers, agent: false }, (res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
    });
    req.on("error", () => {});
    setTimeout(() => reject(new Error("no answer while the body was still being sent")), 5000).unref();
    const chunk = Buffer.alloc(bytes / 2, 0x20);
    req.write(chunk);
    req.write(chunk);
  });
}

const command = JSON.stringify({ type: "message.send", clientId: "c-1", text: "hi" });

// --- Who may call what -----------------------------------------------------------------

test("a computer token gets 403 on the app's routes, the pairing routes and every other route, and nothing reaches Alfred", async () => {
  const warn = mock.method(log, "warn", () => {});
  try {
    const before = seen.length;
    const attempts: [string, string, string | undefined, Record<string, string>][] = [
      ["POST", "/api/commands", command, JSON_TYPE],
      ["POST", "/api/commands", JSON.stringify({ type: "task.run", taskId: "p3r8vx" }), JSON_TYPE],
      ["GET", "/api/events", undefined, {}],
      ["POST", "/api/uploads?name=a.bin", "abc", { "Content-Type": "application/octet-stream" }],
      ["POST", "/api/push", "{}", JSON_TYPE],
      ["GET", "/api/ping", undefined, {}],
      ["GET", "/api/tasks", undefined, {}],
      ["GET", "/api/runs", undefined, {}],
      ["GET", "/api/settings", undefined, {}],
      ["GET", "/api/files/notes/a.md", undefined, {}],
      // There is no pairing route over HTTP; a name that looks like one is refused like any other.
      ["POST", "/api/pair", "{}", JSON_TYPE],
      ["GET", "/api/devices", undefined, {}],
      // The runner routes take one method each.
      ["POST", "/api/runner/stream", "{}", JSON_TYPE],
      ["GET", "/api/runner/results", undefined, {}],
      ["PUT", "/api/runner/results", "{}", JSON_TYPE],
    ];
    for (const [method, p, body, headers] of attempts) {
      const res = await fetch(`${fake}${p}`, { method, headers: { ...auth(computer.token), ...headers }, body });
      assert.equal(res.status, 403, `${method} ${p}`);
      assert.deepEqual(await res.json(), { error: "This device may only use the runner routes." }, `${method} ${p}`);
    }
    assert.equal(seen.length, before, "nothing was forwarded");
    assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).includes(`computer device ${computer.id}`)).length, attempts.length, "each refusal is logged");
  } finally {
    warn.mock.restore();
  }
});

test("an app token and a trigger token get 403 on both runner routes, and nothing reaches Alfred", async () => {
  const before = seen.length;
  for (const token of [app.token, trigger.token]) {
    const stream = await fetch(`${fake}/api/runner/stream`, { headers: auth(token) });
    assert.equal(stream.status, 403);
    const results = await fetch(`${fake}/api/runner/results`, { method: "POST", headers: { ...auth(token), ...JSON_TYPE }, body: "{}" });
    assert.equal(results.status, 403);
  }
  assert.equal(seen.length, before);
  // Without a token they are 401 as any /api/ route is.
  assert.equal((await fetch(`${fake}/api/runner/stream`)).status, 401);
});

test("a role or device id header an app device sends never reaches Alfred, and a computer's own headers are overwritten", async () => {
  const spoof = { "Alfred-Device-Role": "computer", "Alfred-Device-Id": "zzzzzz" };
  const before = seen.length;
  const events = await fetch(`${fake}/api/events`, { headers: { ...auth(app.token), ...spoof } });
  assert.equal(events.status, 200);
  await events.body?.cancel();
  assert.equal((await fetch(`${fake}/api/commands`, { method: "POST", headers: { ...auth(app.token), ...JSON_TYPE, ...spoof }, body: command })).status, 202);
  assert.equal((await fetch(`${fake}/api/uploads?name=a.bin`, { method: "POST", headers: { ...auth(app.token), "Content-Type": "application/octet-stream", ...spoof }, body: "abc" })).status, 202);
  const mine = seen.slice(before);
  assert.deepEqual(mine.map((s) => s.url), ["/events", "/commands", "/uploads?name=a.bin"]);
  for (const s of mine) {
    assert.equal(s.headers["alfred-device-role"], undefined, s.url);
    assert.equal(s.headers["alfred-device-id"], undefined, s.url);
  }

  // A computer's request carries the role and id the workbench knows, not the ones it sent.
  const mark = seen.length;
  const batch = JSON.stringify({ bootId: "b-1", seq: 1, events: [{ type: "report", jobIds: [] }] });
  const sent = await fetch(`${fake}/api/runner/results`, { method: "POST", headers: { ...auth(computer.token), ...JSON_TYPE, "Alfred-Device-Role": "trigger", "Alfred-Device-Id": "zzzzzz" }, body: batch });
  assert.equal(sent.status, 202);
  const stream = await fetch(`${fake}/api/runner/stream`, { headers: { ...auth(computer.token), "Alfred-Device-Role": "app", "Alfred-Device-Id": "zzzzzz" } });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get("content-type"), "application/x-ndjson");
  await stream.body?.cancel();
  const runner = seen.slice(mark);
  assert.deepEqual(runner.map((s) => s.url), ["/runner/results", "/runner/stream"]);
  for (const s of runner) {
    assert.equal(s.headers["alfred-device-role"], "computer", s.url);
    assert.equal(s.headers["alfred-device-id"], computer.id, s.url);
  }
});

test("a results body over the limit is 413 and one that is not JSON is 400, both before Alfred is asked", async () => {
  const before = seen.length;
  const headers = { ...auth(computer.token), ...JSON_TYPE };
  assert.equal(await statusOfChunked(`${fake}/api/runner/results`, headers, MAX_RESULTS_BYTES + 2), 413);
  // A declared length over the limit is refused before the body is read.
  const declared = await new Promise<number>((resolve) => {
    const target = new URL(fake);
    const req = http.request({ host: target.hostname, port: target.port, path: "/api/runner/results", method: "POST", headers: { ...headers, "Content-Length": MAX_RESULTS_BYTES + 1 }, agent: false }, (res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
    });
    req.on("error", () => {});
    req.write("{");
  });
  assert.equal(declared, 413);
  assert.equal((await fetch(`${fake}/api/runner/results`, { method: "POST", headers: { ...auth(computer.token), "Content-Type": "text/plain" }, body: "{}" })).status, 400);
  assert.equal(seen.length, before);
  // The limit itself goes through.
  const exact = '{"bootId":"b-1","seq":1,"events":[]}'.padEnd(MAX_RESULTS_BYTES, " ");
  assert.equal((await fetch(`${fake}/api/runner/results`, { method: "POST", headers, body: exact })).status, 202);
});

test("both runner routes answer 503 while Alfred's socket cannot be reached", async () => {
  const stream = await fetch(`${down}/api/runner/stream`, { headers: auth(computer.token) });
  assert.equal(stream.status, 503);
  const results = await fetch(`${down}/api/runner/results`, { method: "POST", headers: { ...auth(computer.token), ...JSON_TYPE }, body: "{}" });
  assert.equal(results.status, 503);
});

// --- Revocation ----------------------------------------------------------------------------

test("a revoked computer is refused 401 on its next request, and its open stream is closed", async () => {
  const gone = devices.createDevice("old laptop", "computer");
  const runner = new FakeRunner({ url: fake, token: gone.token });
  assert.equal(await runner.connect(), 200);
  await runner.waitFor((m) => m.type === "hello", "the greeting");

  devices.revokeDevice(gone.id);
  const results = await fetch(`${fake}/api/runner/results`, { method: "POST", headers: { ...auth(gone.token), ...JSON_TYPE }, body: "{}" });
  assert.equal(results.status, 401);
  const stream = await fetch(`${fake}/api/runner/stream`, { headers: auth(gone.token) });
  assert.equal(stream.status, 401);
  for (let i = 0; i < 400 && !runner.streamClosed; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(runner.streamClosed, true, "the stream that was open when the device was revoked ended");
});

test("a stream held open ends within one keep-alive interval of `devices revoke`, which runs in another process: the hub then holds no stream for the computer", async () => {
  // The workbench as it runs, with its own revoke check; the revoke goes through a second store on the same file, as the CLI's does.
  const held = await serve(createHandler({ workspace: path.join(tmp, "workspace"), devices, apiSocket: realSocket }));
  const gone = devices.createDevice("held laptop", "computer");
  const runner = new FakeRunner({ url: held, token: gone.token });
  assert.equal(await runner.connect(), 200);
  await runner.waitFor((m) => m.type === "hello", "the greeting");
  for (let i = 0; i < 200 && !hub.online(gone.id); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(hub.online(gone.id), true, "the hub holds the computer's stream");

  new DeviceStore(path.join(tmp, "app")).revokeDevice(gone.id);
  const revokedAt = Date.now();
  while (hub.online(gone.id) && Date.now() - revokedAt < KEEP_ALIVE_MS) await new Promise((r) => setTimeout(r, 25));
  const took = Date.now() - revokedAt;
  assert.equal(hub.online(gone.id), false, "the hub no longer holds a stream for the revoked computer");
  assert.equal(runner.streamClosed, true);
  assert.ok(took < KEEP_ALIVE_MS, `the stream ended ${took} ms after the revoke`);
  // The runner is refused when it comes back, and a job for the computer is refused at once.
  assert.equal(await new FakeRunner({ url: held, token: gone.token }).connect(), 401);
  await assert.rejects(hub.run(gone.id, { profile: "observe", argv: ["true"], timeoutMs: 1000, outputCapBytes: 10 }, new AbortController().signal), { kind: "offline" });
});

// --- Through the workbench to a real hub -----------------------------------------------------

test("a computer behind the workbench takes a job and returns its output and exit", async () => {
  const runner = new FakeRunner({ url: real, token: computer.token });
  assert.equal(await runner.connect(), 200);
  try {
    await runner.waitFor((m) => m.type === "hello", "the greeting");
    const running = hub.run(computer.id, { profile: "observe", argv: ["uname", "-a"], timeoutMs: 5000, outputCapBytes: 100 }, new AbortController().signal);
    const jobId = await runner.nextJob();
    assert.equal((await runner.report([jobId])).status, 200);
    assert.equal((await runner.post([FakeRunner.output(jobId, "Darwin ")])).status, 200);
    assert.equal((await runner.post([FakeRunner.output(jobId, "arm64"), FakeRunner.exit(jobId)])).status, 200);
    const result = await running;
    assert.equal(result.stdout.toString(), "Darwin arm64");
    assert.equal(result.code, 0);
    // A batch the workbench was given twice is applied once.
    const again = await runner.postBody({ bootId: runner.bootId, seq: runner.seq, events: [FakeRunner.exit(jobId, { code: 1 })] });
    assert.deepEqual(again.json, { ack: runner.seq, duplicate: true });
    // The same token on an app route is refused before it gets to Alfred.
    assert.equal((await fetch(`${real}/api/commands`, { method: "POST", headers: { ...auth(computer.token), ...JSON_TYPE }, body: command })).status, 403);
  } finally {
    runner.drop();
  }
});

test("the stream reaches Alfred with the device's own name, whatever name, role or id the client sent; an app device's name header never goes on", async () => {
  const lines = devices.createDevice("书房 Mac", "computer");
  const spoof = { "Alfred-Device-Name": "Evil%0AName", "Alfred-Device-Role": "app", "Alfred-Device-Id": "zzzzzz" };
  const mark = seen.length;
  const stream = await fetch(`${fake}/api/runner/stream`, { headers: { ...auth(lines.token), ...spoof } });
  assert.equal(stream.status, 200);
  await stream.body?.cancel();
  const named = await fetch(`${fake}/api/runner/stream`, { headers: { ...auth(computer.token), "Alfred-Device-Name": "Evil" } });
  await named.body?.cancel();
  const [first, second] = seen.slice(mark);
  assert.equal(first?.headers["alfred-device-name"], encodeURIComponent("书房 Mac"));
  assert.equal(first?.headers["alfred-device-id"], lines.id);
  assert.equal(first?.headers["alfred-device-role"], "computer");
  assert.equal(second?.headers["alfred-device-name"], "laptop");

  const events = await fetch(`${fake}/api/events`, { headers: { ...auth(app.token), "Alfred-Device-Name": "Evil" } });
  await events.body?.cancel();
  assert.equal(seen.at(-1)?.url, "/events");
  assert.equal(seen.at(-1)?.headers["alfred-device-name"], undefined);
});

test("through the real hub the computer's name is the device's own", async () => {
  const stream = await fetch(`${real}/api/runner/stream`, { headers: { ...auth(computer.token), "Alfred-Device-Name": "Evil" } });
  assert.equal(stream.status, 200);
  assert.deepEqual(hub.connected().filter((c) => c.id === computer.id), [{ id: computer.id, name: "laptop" }]);
  await stream.body?.cancel();
});
