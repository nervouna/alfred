import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, mock, test } from "node:test";
import type { TestContext } from "node:test";

// store.ts reads these at import time, so set them before loading the modules under test.
// Unix socket paths are short-limited: keep the temp dir shallow.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { startApi } = await import("../api/server.ts");
const { log } = await import("../log.ts");
const { FakeRunner } = await import("./fake-runner.ts");
const { JobError, JobHub } = await import("./hub.ts");
const { MAX_RESULTS_BYTES } = await import("./protocol.ts");
import type { HubOptions, JobSpec } from "./hub.ts";

let started = 0;

/** An API on a socket of its own with a hub; nothing else of Alfred is behind it. */
async function start(t: TestContext, opts: HubOptions = {}) {
  const socket = path.join(tmp, `s${started++}`, "a.sock");
  const hub = new JobHub(opts);
  const close = await startApi({
    socket,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
    events: { lastId: () => 0, readSince: () => [], subscribe: () => () => {} },
    computers: hub,
  });
  t.after(async () => {
    hub.close();
    await close();
  });
  return { socket, hub };
}

/** A fake runner for the computer on the socket, connected. */
async function runnerOn(t: TestContext, socket: string, deviceId = "aaaaaa") {
  const runner = new FakeRunner({ socket, deviceId });
  assert.equal(await runner.connect(), 200);
  t.after(() => runner.drop());
  await runner.waitFor((m) => m.type === "hello", "the greeting");
  return runner;
}

const SPEC: JobSpec = { profile: "observe", argv: ["echo", "hi"], timeoutMs: 60_000, outputCapBytes: 1024 };

function raw(socket: string, method: string, target: string, headers: http.OutgoingHttpHeaders = {}, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, method, path: target, headers, agent: false }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function settled(promise: Promise<unknown>): Promise<"pending" | "resolved" | "rejected"> {
  const state = await Promise.race([promise.then(() => "resolved" as const, () => "rejected" as const), new Promise<"pending">((r) => setTimeout(() => r("pending"), 60))]);
  return state;
}

// --- Alfred's socket: who may call what -------------------------------------------

test("a request with the computer role is refused on every app route, and a runner route without it is refused", async (t) => {
  const { socket } = await start(t);
  const computer = { "Alfred-Device-Role": "computer", "Alfred-Device-Id": "aaaaaa", "Content-Type": "application/json" };
  for (const [method, target] of [
    ["POST", "/commands"],
    ["POST", "/uploads?name=a.txt"],
    ["GET", "/events"],
    ["GET", "/health"],
    ["GET", "/nothing"],
  ] as const) {
    const res = await raw(socket, method, target, computer, method === "POST" ? "{}" : undefined);
    assert.equal(res.status, 403, `${method} ${target}`);
  }
  for (const [method, target] of [
    ["GET", "/runner/stream"],
    ["POST", "/runner/results"],
  ] as const) {
    const body = method === "POST" ? "{}" : undefined;
    const headers = { "Content-Type": "application/json" };
    assert.equal((await raw(socket, method, target, headers, body)).status, 403, `${method} ${target} without a role`);
    assert.equal((await raw(socket, method, target, { ...headers, "Alfred-Device-Id": "aaaaaa" }, body)).status, 403, `${method} ${target} without a role, with an id`);
    assert.equal((await raw(socket, method, target, { ...headers, "Alfred-Device-Role": "trigger", "Alfred-Device-Id": "aaaaaa" }, body)).status, 403, `${method} ${target} as a trigger`);
    assert.equal((await raw(socket, method, target, { ...headers, "Alfred-Device-Role": "computer" }, body)).status, 403, `${method} ${target} without an id`);
    assert.equal((await raw(socket, method, target, { ...headers, "Alfred-Device-Role": "computer", "Alfred-Device-Id": "bad id" }, body)).status, 403, `${method} ${target} with a bad id`);
  }
  assert.equal((await raw(socket, "POST", "/runner/stream", computer, "{}")).status, 405);
  assert.equal((await raw(socket, "GET", "/runner/results", computer)).status, 405);
});

test("the runner routes answer 503 while no hub is wired in", async (t) => {
  const socket = path.join(tmp, `s${started++}`, "a.sock");
  const close = await startApi({
    socket,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
    events: { lastId: () => 0, readSince: () => [], subscribe: () => () => {} },
  });
  t.after(close);
  const computer = { "Alfred-Device-Role": "computer", "Alfred-Device-Id": "aaaaaa", "Content-Type": "application/json" };
  assert.equal((await raw(socket, "GET", "/runner/stream", computer)).status, 503);
  assert.equal((await raw(socket, "POST", "/runner/results", computer, "{}")).status, 503);
});

test("a results body over the limit is 413, a body that is not a batch is 400", async (t) => {
  const { socket } = await start(t);
  const runner = new FakeRunner({ socket, deviceId: "aaaaaa" });
  // A connection that stays open, as a client's does: the rest of the body is read and dropped, not left to break the connection.
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const big = await runner.postBody(" ".repeat(MAX_RESULTS_BYTES + 1), {}, agent);
  assert.equal(big.status, 413);
  assert.equal((await runner.postBody("{not json")).status, 400);
  assert.equal((await runner.postBody({ bootId: "b", seq: 1, events: [] })).status, 400);
  assert.equal((await runner.postBody("{}", { "Content-Type": "text/plain" })).status, 400);
  // A refused batch advanced nothing: the same sequence number is still next.
  assert.equal((await runner.postBody({ bootId: "b", seq: 1, events: [{ type: "report", jobIds: [] }] })).status, 200);
});

// --- Jobs ---------------------------------------------------------------------------

test("a job goes down the stream, its output arrives in several batches, and its exit resolves run", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const spec: JobSpec = { profile: "operate", argv: ["git", "status"], cwd: "/work", timeoutMs: 5000, outputCapBytes: 1000 };
  const running = hub.run("aaaaaa", spec, new AbortController().signal);
  const jobId = await runner.nextJob();
  assert.deepEqual(runner.of("exec")[0], { type: "exec", jobId, ...spec });

  assert.equal((await runner.report([jobId])).status, 200);
  assert.equal((await runner.post([FakeRunner.output(jobId, "one ")])).status, 200);
  await runner.post([FakeRunner.output(jobId, "two", "stderr"), FakeRunner.output(jobId, "three ")]);
  assert.equal(await settled(running), "pending", "the exit has not come");
  await runner.post([FakeRunner.exit(jobId, { code: 3, durationMs: 77 })]);

  const result = await running;
  assert.equal(result.stdout.toString(), "one three ");
  assert.equal(result.stderr.toString(), "two");
  assert.deepEqual({ code: result.code, signal: result.signal, durationMs: result.durationMs, stoppedBy: result.stoppedBy, truncated: result.truncated }, { code: 3, signal: null, durationMs: 77, stoppedBy: null, truncated: false });
});

test("a job for a computer with no stream is rejected at once, and so is one after its stream dropped", async (t) => {
  const { socket, hub } = await start(t);
  await assert.rejects(hub.run("aaaaaa", SPEC, new AbortController().signal), (err) => err instanceof JobError && err.kind === "offline");
  const runner = await runnerOn(t, socket);
  assert.equal(hub.online("aaaaaa"), true);
  runner.drop();
  for (let i = 0; i < 200 && hub.online("aaaaaa"); i++) await new Promise((r) => setTimeout(r, 5));
  await assert.rejects(hub.run("aaaaaa", SPEC, new AbortController().signal), (err) => err instanceof JobError && err.kind === "offline");
  // Another computer's stream is no use to this one.
  await runnerOn(t, socket, "bbbbbb");
  await assert.rejects(hub.run("aaaaaa", SPEC, new AbortController().signal), (err) => err instanceof JobError && err.kind === "offline");
  // Nothing was queued: a stream that opens later is sent no job.
  const later = await runnerOn(t, socket);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(later.of("exec").length, 0);
});

test("an invalid job is rejected before anything is sent", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  await assert.rejects(hub.run("aaaaaa", { ...SPEC, argv: [] }, new AbortController().signal));
  await assert.rejects(hub.run("aaaaaa", { ...SPEC, outputCapBytes: 0 }, new AbortController().signal));
  assert.equal(runner.of("exec").length, 0);
});

test("an aborted signal sends cancel, and run resolves with the runner's exit carrying cancel", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const abort = new AbortController();
  const running = hub.run("aaaaaa", SPEC, abort.signal);
  const jobId = await runner.nextJob();
  await runner.post([FakeRunner.output(jobId, "partial")]);
  abort.abort();
  await runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
  assert.equal(await settled(running), "pending", "the job waits for the runner's exit");
  await runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "cancel" })]);
  const result = await running;
  assert.equal(result.stoppedBy, "cancel");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.stdout.toString(), "partial");
});

test("a cancel the runner does not answer rejects run after the grace period, and the job is forgotten", async (t) => {
  const { socket, hub } = await start(t, { cancelGraceMs: 60 });
  const runner = await runnerOn(t, socket);
  const abort = new AbortController();
  const running = hub.run("aaaaaa", SPEC, abort.signal);
  const jobId = await runner.nextJob();
  abort.abort();
  await assert.rejects(running, (err) => err instanceof JobError && err.kind === "no-exit");
  // The runner reporting the job afterwards is told to cancel it: the hub no longer holds it.
  await runner.report([jobId]);
  await runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "a cancel after the report");
  // A run whose signal is already aborted sends nothing.
  const before = runner.of("exec").length;
  await assert.rejects(hub.run("aaaaaa", SPEC, AbortSignal.abort()));
  assert.equal(runner.of("exec").length, before);
});

test("output past the cap is cut at exactly the cap and marked truncated, though the runner keeps sending", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const running = hub.run("aaaaaa", { ...SPEC, outputCapBytes: 10 }, new AbortController().signal);
  const jobId = await runner.nextJob();
  await runner.post([FakeRunner.output(jobId, "abcdefgh")]);
  await runner.post([FakeRunner.output(jobId, "ij", "stderr"), FakeRunner.output(jobId, "klmnop")]);
  for (let i = 0; i < 5; i++) await runner.post([FakeRunner.output(jobId, "more and more")]);
  // The runner's own flag says nothing was dropped; Alfred's cut is what marks it.
  await runner.post([FakeRunner.exit(jobId)]);
  const result = await running;
  assert.equal(result.stdout.length + result.stderr.length, 10);
  assert.equal(result.stdout.toString(), "abcdefgh");
  assert.equal(result.stderr.toString(), "ij");
  assert.equal(result.truncated, true);
});

test("output that fills the cap exactly is not truncated, and the runner's own truncated flag is kept", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const exact = hub.run("aaaaaa", { ...SPEC, outputCapBytes: 4 }, new AbortController().signal);
  const first = await runner.nextJob(1);
  await runner.post([FakeRunner.output(first, "abcd"), FakeRunner.exit(first)]);
  const exactResult = await exact;
  assert.equal(exactResult.stdout.toString(), "abcd");
  assert.equal(exactResult.truncated, false);

  const cut = hub.run("aaaaaa", { ...SPEC, outputCapBytes: 4 }, new AbortController().signal);
  const second = await runner.nextJob(2);
  await runner.post([FakeRunner.output(second, "ab"), FakeRunner.exit(second, { truncated: true, stoppedBy: "output-cap", code: null, signal: "SIGKILL" })]);
  const cutResult = await cut;
  assert.equal(cutResult.stdout.toString(), "ab");
  assert.equal(cutResult.truncated, true);
  assert.equal(cutResult.stoppedBy, "output-cap");
});

test("empty output events are valid, acknowledged and retained as nothing, so a flood of them keeps no chunks", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  // The hub's jobs are private; the test reads the retained chunks of this one through a cast.
  const jobs = (hub as unknown as { jobs: Map<string, { stdout: Buffer[]; stderr: Buffer[] }> }).jobs;
  const running = hub.run("aaaaaa", { ...SPEC, outputCapBytes: 10 }, new AbortController().signal);
  const jobId = await runner.nextJob();
  const empty = (stream: "stdout" | "stderr") => ({ type: "output", jobId, stream, data: "" }) as const;
  for (let batch = 0; batch < 10; batch++) {
    const events = Array.from({ length: 1000 }, (_, i) => empty(i % 2 ? "stderr" : "stdout"));
    assert.equal((await runner.post(events)).status, 200, "the batch is acknowledged");
  }
  const retained = jobs.get(jobId);
  assert.ok(retained, "the job is still held");
  assert.equal(retained.stdout.length + retained.stderr.length, 0, "no empty chunk is retained");
  await runner.post([FakeRunner.exit(jobId)]);
  const result = await running;
  assert.equal(result.stdout.length, 0);
  assert.equal(result.stderr.length, 0);
  assert.equal(result.truncated, false);
});

// --- Sequencing ---------------------------------------------------------------------

test("a batch with a boot id and sequence number that was applied is acknowledged and applied once", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const jobId = await runner.nextJob();
  const batch = { bootId: runner.bootId, seq: 1, events: [FakeRunner.output(jobId, "once")] };
  const first = await runner.postBody(batch);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { ack: 1 });
  const again = await runner.postBody(batch);
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { ack: 1, duplicate: true });
  // A replay of an earlier batch after a later one is ignored too.
  await runner.postBody({ bootId: runner.bootId, seq: 2, events: [FakeRunner.output(jobId, " twice")] });
  await runner.postBody(batch);
  await runner.postBody({ bootId: runner.bootId, seq: 3, events: [FakeRunner.exit(jobId)] });
  assert.equal((await running).stdout.toString(), "once twice");
});

test("a gap in the sequence is refused with the number expected, and a new boot id starts again at 1", async (t) => {
  const { socket } = await start(t);
  const runner = await runnerOn(t, socket);
  assert.equal((await runner.postBody({ bootId: runner.bootId, seq: 1, events: [{ type: "report", jobIds: [] }] })).status, 200);
  const gap = await runner.postBody({ bootId: runner.bootId, seq: 3, events: [{ type: "report", jobIds: [] }] });
  assert.equal(gap.status, 409);
  assert.deepEqual(gap.json, { error: "expected batch 2", expectedSeq: 2 });

  const rebooted = new FakeRunner({ socket, deviceId: "aaaaaa" }, "boot-new");
  assert.equal((await rebooted.postBody({ bootId: "boot-new", seq: 4, events: [{ type: "report", jobIds: [] }] })).status, 409);
  assert.equal((await rebooted.report([])).status, 200);
});

// --- Forged results -------------------------------------------------------------------

test("an exit or output for a job issued to another computer, or never issued, changes nothing and is logged", async (t) => {
  const warn = mock.method(log, "warn", () => {});
  t.after(() => warn.mock.restore());
  const { socket, hub } = await start(t);
  const a = await runnerOn(t, socket, "aaaaaa");
  const b = await runnerOn(t, socket, "bbbbbb");
  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const jobId = await a.nextJob();
  await a.post([FakeRunner.output(jobId, "real")]);

  // B forges an output and an exit for A's job, and an exit for a job id that never existed.
  assert.equal((await b.post([FakeRunner.output(jobId, "forged"), FakeRunner.exit(jobId, { code: 99 })])).status, 200);
  assert.equal((await b.post([FakeRunner.exit("never-issued", { code: 98 })])).status, 200);
  assert.equal(await settled(running), "pending", "A's job is still running");
  const lines = warn.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(lines.filter((l) => l.includes("bbbbbb") && l.includes(jobId) && l.includes("issued to another computer")).length, 2);
  assert.equal(lines.filter((l) => l.includes("bbbbbb") && l.includes("never-issued") && l.includes("does not hold")).length, 1);

  await a.post([FakeRunner.exit(jobId, { code: 0 })]);
  const result = await running;
  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString(), "real");
});

// --- Restart, reports and drops --------------------------------------------------------

test("after Alfred restarts, a report of live jobs gets a cancel for each, and a job the hub holds is left alone", async (t) => {
  // The first hub issues a job; "restarting" is a new hub on a new socket, which holds none.
  const old = await start(t);
  const oldRunner = await runnerOn(t, old.socket);
  const stale = old.hub.run("aaaaaa", SPEC, new AbortController().signal);
  const staleId = await oldRunner.nextJob();
  old.hub.close();
  await assert.rejects(stale, (err) => err instanceof JobError && err.kind === "closed");

  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  assert.equal((await runner.report([staleId, "old-job-2"])).status, 200);
  await runner.waitFor((m) => m.type === "cancel" && m.jobId === "old-job-2", "the second cancel");
  assert.deepEqual(runner.of("cancel").map((m) => m.jobId), [staleId, "old-job-2"]);

  // A job this hub holds is not cancelled by a report that lists it.
  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const jobId = await runner.nextJob();
  await runner.report([jobId, "old-job-3"]);
  await runner.waitFor((m) => m.type === "cancel" && m.jobId === "old-job-3", "the third cancel");
  assert.deepEqual(runner.of("cancel").map((m) => m.jobId), [staleId, "old-job-2", "old-job-3"]);
  await runner.post([FakeRunner.exit(jobId)]);
  await running;
});

test("a stream that drops keeps its job within the reconnect window, and the job's exit still arrives", async (t) => {
  const { socket, hub } = await start(t, { reconnectWindowMs: 150 });
  const first = await runnerOn(t, socket);
  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const jobId = await first.nextJob();
  first.drop();
  for (let i = 0; i < 200 && hub.online("aaaaaa"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(await settled(running), "pending", "inside the window");

  // The runner reconnects, reports the job, and finishes it; its output had gone in a batch posted while the stream was down.
  assert.equal((await first.post([FakeRunner.output(jobId, "during the gap")])).status, 200);
  // The same runner connects again, with the same boot id, and reports the job it still has.
  assert.equal(await first.connect(), 200);
  for (let i = 0; i < 200 && first.of("hello").length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await first.report([jobId])).status, 200);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(first.of("cancel").length, 0, "a job the hub holds is not cancelled");
  // The reconnect cleared the window's timer: the job is still pending well past the end of the window.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await settled(running), "pending", "past the window");
  await first.post([FakeRunner.exit(jobId)]);
  const result = await running;
  assert.equal(result.stdout.toString(), "during the gap");
});

test("a stream that stays down past the reconnect window rejects its job as lost, and the job is forgotten", async (t) => {
  const { socket, hub } = await start(t, { reconnectWindowMs: 80 });
  const runner = await runnerOn(t, socket);
  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const jobId = await runner.nextJob();
  runner.drop();
  await assert.rejects(running, (err) => err instanceof JobError && err.kind === "lost");
  // The runner comes back and reports the job: the hub forgot it, so it is told to cancel.
  const back = await runnerOn(t, socket);
  await back.report([jobId]);
  await back.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
});

test("a second stream from the same computer replaces the first, which is closed", async (t) => {
  const { socket, hub } = await start(t);
  const first = await runnerOn(t, socket);
  const second = await runnerOn(t, socket);
  for (let i = 0; i < 200 && !first.streamClosed; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(first.streamClosed, true);
  assert.equal(second.streamClosed, false);
  assert.equal(hub.online("aaaaaa"), true, "the replaced stream's close is not a drop");

  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const jobId = await second.nextJob();
  assert.equal(first.of("exec").length, 0);
  await second.post([FakeRunner.exit(jobId)]);
  await running;
});

test("the stream greets with its id and keep-alive interval, then pings", async (t) => {
  const { socket } = await start(t, { keepAliveMs: 25 });
  const runner = await runnerOn(t, socket);
  const hello = runner.of("hello")[0];
  assert.ok(hello && hello.streamId.length > 0);
  assert.equal(hello.keepAliveMs, 25);
  await runner.waitFor((m) => m.type === "ping", "a ping");
});

test("closing the hub rejects pending jobs and ends the streams", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const running = hub.run("aaaaaa", SPEC, new AbortController().signal);
  await runner.nextJob();
  hub.close();
  await assert.rejects(running, (err) => err instanceof JobError && err.kind === "closed");
  for (let i = 0; i < 200 && !runner.streamClosed; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(runner.streamClosed, true);
});

// --- Connected computers ---------------------------------------------------------

/** Opens a runner stream on the socket with the headers the workbench would set; resolves with the open request once the greeting is in. */
function openStream(socket: string, deviceId: string, name?: string): Promise<http.ClientRequest> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { "Alfred-Device-Role": "computer", "Alfred-Device-Id": deviceId };
    if (name !== undefined) headers["Alfred-Device-Name"] = name;
    const req = http.request({ socketPath: socket, method: "GET", path: "/runner/stream", headers, agent: false }, (res) => {
      res.once("data", () => resolve(req));
    });
    req.on("error", () => {});
    setTimeout(() => reject(new Error("no greeting")), 3000).unref();
    req.end();
  });
}

async function until(what: string, condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("connected() follows connect and disconnect, with the name the workbench sent (percent-encoded) and the id when none came", async (t) => {
  const { socket, hub } = await start(t);
  assert.deepEqual(hub.connected(), []);

  const a = await openStream(socket, "aaaaaa", encodeURIComponent("书房的 Mac"));
  assert.deepEqual(hub.connected(), [{ id: "aaaaaa", name: "书房的 Mac" }]);
  const b = await openStream(socket, "bbbbbb");
  assert.deepEqual(hub.connected(), [{ id: "aaaaaa", name: "书房的 Mac" }, { id: "bbbbbb", name: "bbbbbb" }]);
  const bad = await openStream(socket, "cccccc", "%E0%A4%A");
  assert.deepEqual(hub.connected().find((c) => c.id === "cccccc"), { id: "cccccc", name: "cccccc" }, "a malformed name is not used");

  a.destroy();
  await until("a to leave", () => !hub.online("aaaaaa"));
  assert.deepEqual(hub.connected().map((c) => c.id), ["bbbbbb", "cccccc"]);
  b.destroy();
  bad.destroy();
  await until("all to leave", () => hub.connected().length === 0);

  const again = await openStream(socket, "aaaaaa", "Renamed");
  assert.deepEqual(hub.connected(), [{ id: "aaaaaa", name: "Renamed" }]);
  again.destroy();
});
