// The job hub's stdin and long jobs (docs/computers.md, "Jobs, in the hub"): a fake runner on a socket, a fake clock where
// time matters, no process.

import assert from "node:assert/strict";
import fs from "node:fs";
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
const { FakeRunner } = await import("./fake-runner.ts");
const { ENDED_JOB_RETENTION_MS, JobError, JobHub, LONG_JOB_OUTPUT_KEEP_BYTES, LongJobLimitError, MAX_LIVE_LONG_JOBS } = await import("./hub.ts");
import type { HubOptions, JobSpec, LongOutcome } from "./hub.ts";

let started = 0;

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

async function runnerOn(t: TestContext, socket: string, deviceId = "aaaaaa") {
  const runner = new FakeRunner({ socket, deviceId });
  assert.equal(await runner.connect(), 200);
  t.after(() => runner.drop());
  await runner.waitFor((m) => m.type === "hello", "the greeting");
  return runner;
}

const SPEC: JobSpec = { profile: "observe", argv: ["echo", "hi"], timeoutMs: 60_000, outputCapBytes: 1024 };
const LONG: JobSpec = { profile: "observe", argv: ["make", "all"], timeoutMs: 6 * 60 * 60 * 1000, outputCapBytes: 16 * 1024 * 1024 };

test("a job's stdin goes down as base64, at most 1 MiB decoded, and a bigger one is refused before anything is sent", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const running = hub.run("aaaaaa", { ...SPEC, stdin: Buffer.from("hello\n") }, new AbortController().signal);
  const jobId = await runner.nextJob();
  assert.equal(runner.of("exec")[0]?.stdin, Buffer.from("hello\n").toString("base64"));
  await runner.post([FakeRunner.exit(jobId)]);
  await running;

  const none = hub.run("aaaaaa", SPEC, new AbortController().signal);
  const noneId = await runner.nextJob(2);
  assert.equal("stdin" in (runner.of("exec")[1] ?? {}), false, "without stdin the key is absent");
  await runner.post([FakeRunner.exit(noneId)]);
  await none;

  // The largest write goes down whole: the stream's unread limit leaves room for it.
  const atCap = hub.run("aaaaaa", { ...SPEC, stdin: Buffer.alloc(1024 * 1024, "a") }, new AbortController().signal);
  const atCapId = await runner.nextJob(3);
  assert.equal(runner.of("exec")[2]?.stdin?.length, 1398104);
  await runner.post([FakeRunner.exit(atCapId)]);
  await atCap;

  await assert.rejects(hub.run("aaaaaa", { ...SPEC, stdin: Buffer.alloc(1024 * 1024 + 1) }, new AbortController().signal));
  assert.throws(() => hub.startLong("aaaaaa", "x", { ...SPEC, stdin: Buffer.alloc(1024 * 1024 + 1) }));
  assert.equal(runner.of("exec").length, 3, "the oversized stdin never went down");
});

test("a long job starts at once, shows a running tail, is cancelled with stoppedBy cancel, and reports its end once", async (t) => {
  const { socket, hub } = await start(t, { cancelGraceMs: 200 });
  const runner = await runnerOn(t, socket);
  const ended: [string, LongOutcome][] = [];
  const { jobId } = hub.startLong("aaaaaa", "x", LONG, (id, outcome) => ended.push([id, outcome]));
  assert.equal(await runner.nextJob(), jobId);
  assert.equal(runner.of("exec")[0]?.timeoutMs, 6 * 60 * 60 * 1000);
  assert.equal(hub.longStatus(jobId, "x")?.state, "running");

  await runner.post([FakeRunner.output(jobId, "building 1\n"), FakeRunner.output(jobId, "warn\n", "stderr"), FakeRunner.output(jobId, "building 2\n")]);
  const mid = hub.longStatus(jobId, "x");
  assert.equal(mid?.state, "running");
  assert.equal(mid?.stdout.toString(), "building 1\nbuilding 2\n");
  assert.equal(mid?.stderr.toString(), "warn\n");
  assert.equal(ended.length, 0);

  assert.equal(hub.cancelLong(jobId, "x"), "sent");
  await runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
  assert.equal(hub.longStatus(jobId, "x")?.cancelRequested, true);
  await runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "cancel", durationMs: 1234 })]);
  const done = hub.longStatus(jobId, "x");
  assert.equal(done?.state, "ended");
  assert.deepEqual(done?.exit, { code: null, signal: "SIGTERM", stoppedBy: "cancel", truncated: false });
  assert.equal(done?.durationMs, 1234);
  assert.equal(done?.stdout.toString(), "building 1\nbuilding 2\n", "the output stays readable after the end");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]?.[0], jobId);
  assert.equal(ended[0]?.[1].stdoutBytes, 22);
  assert.equal(hub.cancelLong(jobId, "x"), "ended");
});

test("a long job's exit by its own timeout is reported as the runner gives it", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", { ...LONG, timeoutMs: 3000 });
  await runner.nextJob();
  assert.equal(runner.of("exec")[0]?.timeoutMs, 3000);
  await runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "timeout", durationMs: 3001 })]);
  assert.equal(hub.longStatus(jobId, "x")?.exit?.stoppedBy, "timeout");
});

test("a runner that never reports a long job's exit ends it as no-exit after its timeout and the grace", async (t) => {
  const { socket, hub } = await start(t, { cancelGraceMs: 500 });
  const runner = await runnerOn(t, socket);
  // The clock is faked only now: the stack above ran on real timers.
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const ended: LongOutcome[] = [];
  const { jobId } = hub.startLong("aaaaaa", "x", { ...LONG, timeoutMs: 2000 }, (_id, o) => ended.push(o));
  mock.timers.tick(2499);
  assert.equal(hub.longStatus(jobId, "x")?.state, "running");
  mock.timers.tick(1);
  assert.equal(hub.longStatus(jobId, "x")?.state, "ended");
  assert.equal(ended[0]?.error, "no-exit");
});

test("a cancelled long job whose runner never reports the exit ends as no-exit after the grace", async (t) => {
  const { socket, hub } = await start(t, { cancelGraceMs: 80 });
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", LONG);
  await runner.nextJob();
  assert.equal(hub.cancelLong(jobId, "x"), "sent");
  for (let i = 0; i < 200 && hub.longStatus(jobId, "x")?.state !== "ended"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(hub.longStatus(jobId, "x")?.error, "no-exit");
});

test("a bot has at most four live long jobs: a fifth is refused, another bot is not affected, and an ended job frees a place", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  assert.equal(MAX_LIVE_LONG_JOBS, 4);
  const ids = Array.from({ length: MAX_LIVE_LONG_JOBS }, () => hub.startLong("aaaaaa", "x", LONG).jobId);
  await runner.nextJob(4);
  assert.throws(() => hub.startLong("aaaaaa", "x", LONG), LongJobLimitError);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runner.of("exec").length, 4, "the fifth was not sent");
  assert.ok(hub.startLong("aaaaaa", "y", LONG).jobId, "another bot has its own four");
  await runner.post([FakeRunner.exit(ids[0] ?? "")]);
  assert.doesNotThrow(() => hub.startLong("aaaaaa", "x", LONG));
});

test("a long job is its bot's: another bot's status and cancel are refused and the job keeps running; an unknown id gets the same answer", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", LONG);
  await runner.nextJob();
  assert.equal(hub.longStatus(jobId, "y"), undefined);
  assert.equal(hub.cancelLong(jobId, "y"), "unknown");
  assert.equal(hub.cancelLong("no-such-job", "x"), "unknown");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runner.of("cancel").length, 0, "no cancel reached the runner");
  assert.equal(hub.longStatus(jobId, "x")?.state, "running");
  assert.equal(hub.longStatus(jobId, "x")?.cancelRequested, false);
});

test("a long job is refused for a computer with no stream, and one whose stream drops past the window ends as lost", async (t) => {
  const { socket, hub } = await start(t, { reconnectWindowMs: 60 });
  assert.throws(() => hub.startLong("aaaaaa", "x", LONG), (err) => err instanceof JobError && err.kind === "offline");
  const runner = await runnerOn(t, socket);
  const ended: LongOutcome[] = [];
  const { jobId } = hub.startLong("aaaaaa", "x", LONG, (_id, o) => ended.push(o));
  await runner.nextJob();
  runner.drop();
  for (let i = 0; i < 200 && ended.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ended[0]?.error, "lost");
  assert.equal(hub.longStatus(jobId, "x")?.error, "lost");
});

test("an ended long job is readable for an hour and then dropped, by the hub's clock", async (t) => {
  let clock = 1_000_000;
  const { socket, hub } = await start(t, { now: () => clock });
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", LONG);
  await runner.nextJob();
  clock += 5000;
  assert.equal(hub.longStatus(jobId, "x")?.durationMs, 5000, "a running job's duration follows the clock");
  await runner.post([FakeRunner.exit(jobId, { durationMs: 5200 })]);
  clock += ENDED_JOB_RETENTION_MS - 1;
  assert.equal(hub.longStatus(jobId, "x")?.state, "ended");
  clock += 1;
  assert.equal(hub.longStatus(jobId, "x"), undefined);
  assert.equal(hub.cancelLong(jobId, "x"), "unknown");
});

test("a long job keeps the last 1 MiB of its output, cut from the front, and counts all of it", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", LONG);
  await runner.nextJob();
  const half = LONG_JOB_OUTPUT_KEEP_BYTES / 2;
  // A batch is at most 1 MiB of JSON: the output goes in several.
  await runner.post([FakeRunner.output(jobId, Buffer.alloc(half, "a"))]);
  await runner.post([FakeRunner.output(jobId, Buffer.alloc(half, "b"), "stderr")]);
  await runner.post([FakeRunner.output(jobId, Buffer.alloc(100, "c"))]);
  const status = hub.longStatus(jobId, "x");
  assert.equal(status?.cutBytes, 100);
  assert.equal((status?.stdout.length ?? 0) + (status?.stderr.length ?? 0), LONG_JOB_OUTPUT_KEEP_BYTES);
  assert.equal(status?.stdout.length, half);
  assert.equal(status?.stdout.subarray(-100).toString(), "c".repeat(100));
  assert.equal(status?.stdoutBytes, half + 100);
  await runner.post([FakeRunner.exit(jobId)]);
  assert.equal(hub.longStatus(jobId, "x")?.exit?.truncated, true, "an end with output cut says so");
});

test("a job outlives the call that asked for others: another job's abort does not touch it, and the bot reads its end later", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", LONG);
  await runner.nextJob();
  const stop = new AbortController();
  const other = hub.run("aaaaaa", SPEC, stop.signal);
  const otherId = await runner.nextJob(2);
  stop.abort();
  await runner.post([FakeRunner.exit(otherId, { stoppedBy: "cancel", code: null, signal: "SIGTERM" })]);
  await other;
  assert.equal(runner.of("cancel").filter((m) => m.jobId === jobId).length, 0);
  await runner.post([FakeRunner.output(jobId, "late\n"), FakeRunner.exit(jobId, { durationMs: 9000 })]);
  assert.equal(hub.longStatus(jobId, "x")?.stdout.toString(), "late\n");
  assert.equal(hub.longStatus(jobId, "x")?.exit?.code, 0);
});

test("a restart of the hub drops its long jobs, and the runner's report of one leads to its cancel", async (t) => {
  const first = await start(t);
  const runner1 = await runnerOn(t, first.socket);
  const ended: LongOutcome[] = [];
  const { jobId } = first.hub.startLong("aaaaaa", "x", LONG, (_id, o) => ended.push(o));
  await runner1.nextJob();
  first.hub.close();
  assert.equal(ended[0]?.error, "closed");

  // Alfred is back with a hub that holds nothing; the runner reconnects and reports what it still runs.
  const second = await start(t);
  assert.equal(second.hub.longStatus(jobId, "x"), undefined);
  const runner2 = await runnerOn(t, second.socket);
  assert.equal((await runner2.report([jobId])).status, 200);
  await runner2.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel after the report");
});

test("a cancel asked while the computer was away is sent when its runner reports the job after reconnecting", async (t) => {
  const { socket, hub } = await start(t);
  const runner = await runnerOn(t, socket);
  const { jobId } = hub.startLong("aaaaaa", "x", LONG);
  await runner.nextJob();
  runner.drop();
  for (let i = 0; i < 200 && hub.online("aaaaaa"); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(hub.cancelLong(jobId, "x"), "sent");
  const back = await runnerOn(t, socket);
  assert.equal((await back.report([jobId])).status, 200);
  await back.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel after the reconnect");
});
