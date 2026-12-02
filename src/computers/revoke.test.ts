// A grant withdrawn or lowered stops the bot's long jobs on that computer (docs/computers.md, "Grants"): the grant store
// and the job hub wired by cancelJobsOnReducedAccess, with a fake runner per computer on a socket.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { TestContext } from "node:test";

// store.ts reads these at import time, so set them before loading the modules under test.
// Unix socket paths are short-limited: keep the temp dir shallow.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { startApi } = await import("../api/server.ts");
const { EventLog } = await import("../events.ts");
const { ComputerAccess, reducesAccess } = await import("./access.ts");
const { FakeRunner } = await import("./fake-runner.ts");
const { JobHub } = await import("./hub.ts");
const { cancelJobsOnReducedAccess } = await import("./revoke.ts");
import type { JobSpec, LongOutcome } from "./hub.ts";

const LONG: JobSpec = { profile: "operate", argv: ["make", "all"], timeoutMs: 6 * 60 * 60 * 1000, outputCapBytes: 16 * 1024 * 1024 };
type Profile = "observe" | "operate" | "none";

let stacks = 0;

async function setup(t: TestContext) {
  const n = stacks++;
  const socket = path.join(tmp, `s${n}`, "a.sock");
  const hub = new JobHub({ cancelGraceMs: 5000 });
  const close = await startApi({
    socket,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
    events: { lastId: () => 0, readSince: () => [], subscribe: () => () => {} },
    computers: hub,
  });
  const runners = new Map<string, InstanceType<typeof FakeRunner>>();
  t.after(async () => {
    for (const runner of runners.values()) runner.drop();
    hub.close();
    await close();
  });
  for (const id of ["c1", "c2"]) {
    const runner = new FakeRunner({ socket, deviceId: id });
    assert.equal(await runner.connect(), 200);
    await runner.waitFor((m) => m.type === "hello", "the greeting");
    runners.set(id, runner);
  }
  const access = new ComputerAccess({ events: new EventLog(path.join(tmp, `events-${n}.jsonl`)) });
  cancelJobsOnReducedAccess(access, hub);
  const set = (botId: string, computerId: string, profile: Profile) => access.record({ botId, computerId, computerName: computerId, profile });
  const ends: { jobId: string; outcome: LongOutcome }[] = [];
  const start = (computerId: string, botId: string) => hub.startLong(computerId, botId, LONG, (jobId, outcome) => ends.push({ jobId, outcome })).jobId;
  const runner = (id: string) => runners.get(id) as InstanceType<typeof FakeRunner>;
  const cancelled = (id: string, jobId: string) => runner(id).of("cancel").some((m) => m.jobId === jobId);
  return { hub, set, start, runner, ends, cancelled };
}

test("withdrawing a grant cancels the bot's live long jobs on that computer, and nothing else", async (t) => {
  const s = await setup(t);
  s.set("x", "c1", "operate");
  s.set("x", "c2", "operate");
  s.set("y", "c1", "operate");
  const mine = s.start("c1", "x");
  const mineToo = s.start("c1", "x");
  const elsewhere = s.start("c2", "x");
  const others = s.start("c1", "y");
  await s.runner("c1").nextJob(3);
  await s.runner("c2").nextJob(1);

  s.set("x", "c1", "none");
  await s.runner("c1").waitFor((m) => m.type === "cancel" && m.jobId === mine, "the cancel");
  await s.runner("c1").waitFor((m) => m.type === "cancel" && m.jobId === mineToo, "the second cancel");
  assert.equal(s.hub.longStatus(mine, "x")?.cancelRequested, true);
  assert.equal(s.hub.longStatus(elsewhere, "x")?.cancelRequested, false, "the same bot's job on another computer");
  assert.equal(s.hub.longStatus(others, "y")?.cancelRequested, false, "another bot's job on the same computer");
  assert.equal(s.cancelled("c2", elsewhere), false);
  assert.equal(s.cancelled("c1", others), false);

  await s.runner("c1").post([FakeRunner.exit(mine, { code: null, signal: "SIGTERM", stoppedBy: "cancel", durationMs: 10 }), FakeRunner.exit(mineToo, { code: null, signal: "SIGTERM", stoppedBy: "cancel", durationMs: 10 })]);
  assert.deepEqual(s.ends.map((e) => e.jobId).sort(), [mine, mineToo].sort(), "each end is reported once");
  for (const end of s.ends) assert.equal(end.outcome.exit?.stoppedBy, "cancel");
  assert.equal(s.hub.longStatus(elsewhere, "x")?.state, "running");
  assert.equal(s.hub.longStatus(others, "y")?.state, "running");
});

test("lowering operate to observe cancels the bot's jobs on that computer", async (t) => {
  const s = await setup(t);
  s.set("x", "c1", "operate");
  const job = s.start("c1", "x");
  await s.runner("c1").nextJob();
  s.set("x", "c1", "observe");
  await s.runner("c1").waitFor((m) => m.type === "cancel" && m.jobId === job, "the cancel");
  await s.runner("c1").post([FakeRunner.exit(job, { code: null, signal: "SIGTERM", stoppedBy: "cancel", durationMs: 10 })]);
  assert.equal(s.ends.length, 1);
  assert.equal(s.ends[0]?.outcome.exit?.stoppedBy, "cancel");
});

test("raising a grant, or granting the same profile again, cancels nothing", async (t) => {
  const fresh = await setup(t);
  fresh.set("x", "c1", "observe");
  const keep = fresh.start("c1", "x");
  await fresh.runner("c1").nextJob();
  fresh.set("x", "c1", "operate");
  fresh.set("x", "c1", "operate");
  fresh.set("z", "c1", "none");
  assert.equal(fresh.hub.longStatus(keep, "x")?.cancelRequested, false);
  assert.equal(fresh.cancelled("c1", keep), false);
});

test("which changes reduce access", () => {
  const g = (profile: "observe" | "operate") => ({ botId: "x", computerId: "c1", computerName: "c1", profile });
  assert.equal(reducesAccess({ botId: "x", computerId: "c1", from: g("operate") }), true);
  assert.equal(reducesAccess({ botId: "x", computerId: "c1", from: g("observe") }), true);
  assert.equal(reducesAccess({ botId: "x", computerId: "c1", from: g("operate"), to: g("observe") }), true);
  assert.equal(reducesAccess({ botId: "x", computerId: "c1", from: g("observe"), to: g("operate") }), false);
  assert.equal(reducesAccess({ botId: "x", computerId: "c1", from: g("operate"), to: g("operate") }), false);
  assert.equal(reducesAccess({ botId: "x", computerId: "c1", to: g("operate") }), false);
  assert.equal(reducesAccess({ botId: "x", computerId: "c1" }), false);
});
