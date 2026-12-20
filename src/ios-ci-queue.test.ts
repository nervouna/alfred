import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { reviewIOS } from "../scripts/review-ios.ts";
import { initializeSimulator } from "../scripts/ios-ci/cli.ts";
import { environment, observeQueue, queueEnvironment, sessionLimitMs, status, verifyPostBuild } from "../scripts/ios-ci/host.ts";
import { account, candidateCommand } from "../scripts/ios-ci/isolation.ts";
import { hostedRunner } from "../scripts/ios-ci/session.ts";
import { dispatchTest } from "../scripts/ios-ci/slot.ts";
import type { Diagnostic, Session, TestResult } from "../scripts/ios-ci/results.ts";

const holder = { pid: 34, slot: "1", session: "original", udid: "device" };
const facts = {
  head: "a".repeat(40), base: "b".repeat(40), attempt: "1", run: "2", udid: holder.udid, session: holder.session,
  queue: true, isolated: true, scratch: true, controller: "trusted", boundary: "verified", source: "source",
};
const idle = "slots (2):\n  slot 1: free\n  slot 2: free\nwaiting (0):\n";
const busy = idle.replace("slot 1: free", [
  "slot 1: pid 34, running since 09:32:40 (1m)", "    session: original", "    device:  iPhone 18 Pro (device)",
  "    cwd:     /private", "    command: node private", "    limit:   1h26m, 1h25m left",
].join("\n"));
const footer = "booted simulators no slot holds (0):\n";
const timeout = { exit: 125, text: busy, error: "simq: `xcrun simctl list devices -j` did not finish within 1m; CoreSimulator may be stuck\n" };
const ready = { exit: 0, text: busy + footer, error: "" };
const samples = "sample 0 234\nsample 0 14\nsample 1 2\nsample 2 1\nsample 3 0\nsample 4 1\nsample 5 1\n1\n";
const readinessScript = join(import.meta.dirname, "../scripts/ios-ci/readiness.sh");

test("the readiness script requires the selected device and a valid lease before querying the simulator", () => {
  execFileSync("/bin/bash", ["-n", readinessScript]);
  for (const [device, slot] of [["other", "1"], [holder.udid, "3"]] as const) {
    const result = spawnSync("/bin/bash", [readinessScript, holder.udid, "/bin/false"], {
      env: { SIMQ_DEVICE: device, SIMQ_SLOT: slot }, timeout: 2000, encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
});

test("the status process allows transport time beyond the listing deadline and still rejects 124", async () => {
  const deadlines: number[] = [];
  const progress: Diagnostic = {};
  await assert.rejects(observeQueue(AbortSignal.timeout(1000), progress, async timeoutMs => {
    deadlines.push(timeoutMs);
    return { ...ready, exit: 124 };
  }, holder, () => holder));
  assert.deepEqual(deadlines, [120_000]);
  assert.deepEqual(progress, { reason: "status-timeout", statusExit: 124 });
});

function simulation(failure = "", exit = 0, readiness = samples) {
  const device = "iPhone 18 Pro (device)";
  const target = { developer: "developer", sdk: "27.2", runtime: "host.iOS-27-2", udid: holder.udid };
  const root = "/synthetic";
  const cancel = new AbortController();
  const steps: string[] = [];
  const report: Parameters<typeof initializeSimulator>[4] = {
    started: Date.now() - 1000, phase: "queue", setupMs: 0, initialization: null,
  };
  const tools: NonNullable<Parameters<typeof initializeSimulator>[5]> = {
    async status(dir, developer, signal, progress, lease) {
      assert.equal(dir, root);
      assert.equal(developer, target.developer);
      assert.equal(lease, undefined);
      assert.equal(signal.aborted, false);
      const stage = steps.includes("run") ? "released" : "idle";
      steps.push(stage);
      const text = failure === stage ? busy : idle;
      await observeQueue(signal, progress, async () => ({ ...ready, text: text + footer }));
    },
    async device(developer, sdk, state) {
      assert.deepEqual([developer, sdk, state], [target.developer, target.sdk, "Shutdown"]);
      const stage = steps.includes("run") ? "stopped" : "original";
      steps.push(stage);
      if (failure === "unverified" && stage === "stopped") throw new Error("private");
      return { sdk, runtime: target.runtime, udid: failure === stage ? "other" : holder.udid };
    },
    async verifyBoundary() {
      const stage = steps.includes("run") ? "after" : "before";
      steps.push(stage);
      return failure === stage ? "changed" : facts.boundary;
    },
    verifyQueue(dir) {
      assert.equal(dir, root);
      steps.push("pin");
      if (failure === "pin") throw new Error("private");
      return "/synthetic/simq";
    },
    start(argv, options) {
      steps.push("run");
      assert.deepEqual(argv, [
        "/synthetic/simq", "run", "--device", holder.udid, "--time-limit", "780s", "--",
        "/bin/bash", readinessScript, holder.udid, "/synthetic/bin/xcrun",
      ]);
      assert.deepEqual(options.env, queueEnvironment(root, target.developer));
      assert.equal(options.input, undefined);
      assert.equal(options.cwd, root);
      assert.equal(options.timeout, 1_380_000);
      assert.equal(options.grace, 165_000);
      assert.equal(options.signal, cancel.signal);
      if (failure === "abort") cancel.abort();
      if (failure === "launch") throw new Error("private");
      if (failure === "oversize") options.error?.("x".repeat(4096));
      options.error?.("simq: got slot " + (failure === "acquire" ? "3" : "1") + "\n");
      options.error?.("simq: booting " + (failure === "boot" ? "other" : device) + "\n");
      options.error?.("simq: booted in " + (failure === "duration" ? "private" : "146s") + "\n");
      options.output?.(readiness.slice(0, 6));
      options.output?.(readiness.slice(6));
      if (failure === "shutdown-timeout" || failure === "shutdown-failed") {
        const reason = failure === "shutdown-timeout" ? "`xcrun simctl shutdown device` did not finish within 2m" :
          "`xcrun simctl shutdown` failed: private";
        options.error?.("simq: could not shut down " + device + ": " + reason + ". `simq status` lists it while it stays up; " +
          "shut it down with `xcrun simctl shutdown device`.\n");
      } else if (failure !== "missing") {
        options.error?.("simq: shut down " + (failure === "wrong" ? "other" : device) + "\n");
      }
      if (failure === "contradiction") options.error?.("simq: could not shut down private\n");
      if (failure === "extra") options.error?.("private\n");
      const duration = failure === "incomplete" ? "private" : "3m\n";
      options.error?.("simq: released slot " + (failure === "slot" ? "2" : "1") + " after " + duration);
      return { active: () => false, finished: Promise.resolve(exit), stop: async () => exit };
    },
  };
  async function run() {
    await initializeSimulator(root, target, facts.boundary, cancel.signal, report, tools);
    steps.push("handoff");
  }
  if (failure === "cancel") cancel.abort();
  return { steps, report, run };
}

test("a single preparation slot initializes only the verified device before handoff", async t => {
  let time = 1000;
  t.mock.method(Date, "now", () => time += 10);
  const { steps, report, run } = simulation();
  await run();
  assert.deepEqual(steps, ["idle", "original", "before", "pin", "run", "released", "stopped", "after", "handoff"]);
  assert.equal(report.initialization?.verified, true);
  assert.equal(report.initialization?.exit, 0);
  assert.ok(report.initialization!.elapsedMs >= 10);
  assert.ok(report.setupMs >= 1000 + report.initialization!.elapsedMs);
  await assert.rejects(run());
  assert.equal(steps.filter(step => step === "run").length, 1);
});

test("an unverified prerequisite, interrupted slot or failed release never hands off or retries", async () => {
  for (const failure of ["idle", "original", "before", "pin", "cancel"]) {
    const { steps, report, run } = simulation(failure);
    await assert.rejects(run());
    assert.ok(!steps.includes("run") && !steps.includes("handoff"));
    assert.equal(report.initialization?.verified, false);
  }
  for (const failure of [
    "released", "stopped", "after", "unverified", "abort", "launch", "missing", "wrong", "slot", "contradiction", "oversize",
  ]) {
    const { steps, report, run } = simulation(failure);
    await assert.rejects(run(), failure);
    assert.ok(!steps.includes("handoff"), failure);
    assert.equal(report.initialization?.verified, false);
    assert.doesNotMatch(JSON.stringify(report), /private|simq|synthetic/);
    assert.ok(steps.includes("released"), failure);
  }
  const interrupted = simulation("released", 124);
  await assert.rejects(interrupted.run());
  assert.equal(interrupted.report.initialization?.exit, 124);
  assert.equal(interrupted.report.reason, "slot");
  for (const exit of [1, 124, 125, 143]) {
    const { steps, report, run } = simulation("", exit);
    await assert.rejects(run());
    await assert.rejects(run());
    assert.equal(report.initialization?.exit, exit);
    assert.equal(report.initialization?.verified, false);
    assert.equal(report.reason, "readiness");
    assert.deepEqual(steps.slice(4), ["run", "released", "stopped"]);
  }
});

test("a zero command exit and idle postconditions cannot hide a failed shutdown or ambiguous receipt", async () => {
  for (const [failure, reason] of [
    ["acquire", "acquisition"], ["boot", "boot"], ["duration", "boot"], ["incomplete", "release"],
    ["shutdown-timeout", "shutdown-timeout"], ["shutdown-failed", "shutdown-failed"], ["wrong", "shutdown"],
    ["missing", "shutdown"], ["slot", "release"], ["extra", "extra-output"], ["contradiction", "extra-output"],
  ] as const) {
    const { steps, report, run } = simulation(failure);
    await assert.rejects(run(), failure);
    assert.equal(report.initialization?.exit, 0);
    assert.equal(report.initialization?.verified, false);
    assert.equal(report.reason, reason);
    assert.deepEqual(steps.slice(4), ["run", "released", "stopped"]);
    assert.doesNotMatch(JSON.stringify(report), /private|simq|synthetic|device/);
  }
});

test("the preparation budget includes slow readings and every gap before the five responsive samples", async () => {
  const readings = "sample 1 1\nsample 2 1\nsample 3 1\nsample 4 1\nsample 5 1\n1\n";
  const complete = simulation("", 0, "sample 0 749\n" + readings);
  await complete.run();
  assert.equal(complete.report.initialization?.verified, true);
  assert.equal(complete.steps.at(-1), "handoff");
  for (const [seconds, exit] of [[751, 0], [749, 124]] as const) {
    const blocked = simulation("", exit, "sample 0 " + seconds + "\n" + readings);
    await assert.rejects(blocked.run());
    assert.deepEqual(blocked.steps.slice(4), ["run", "released", "stopped"]);
    assert.equal(blocked.report.reason, "readiness");
    assert.equal(blocked.report.initialization?.exit, exit);
    assert.equal(blocked.report.initialization?.verified, false);
  }
});

test("only five consecutive responsive observations from the acquired slot allow handoff", async () => {
  for (const invalid of [
    "", "sample 5 1\n1\n", samples.slice(0, -1), samples + "private\n", samples + samples, "sample 0 650\n" + samples,
    samples.replace("sample 2 1", "sample 2 7"), samples.replace("sample 3 0", "sample 1 0"),
    samples.replace("sample 4 1\n", ""), samples.replace("5 1\n1\n", "5 1\n2\n"), "x".repeat(2048) + samples,
  ]) {
    const { run, report, steps } = simulation("", 0, invalid);
    await assert.rejects(run());
    await assert.rejects(run());
    assert.deepEqual(steps.slice(4), ["run", "released", "stopped"]);
    assert.equal(report.initialization?.verified, false);
    assert.equal(report.reason, "readiness");
    assert.doesNotMatch(JSON.stringify(report), /sample|private|simq|synthetic/);
  }
  const changed = simulation("", 0, "sample 1 1\nsample 2 1\nsample 1 3\n" + samples);
  await changed.run();
  assert.equal(changed.report.initialization?.verified, true);
  const slow = simulation("", 0, "sample 0 131\nsample 0 5\nsample 0 10\nsample 1 3\nsample 2 1\nsample 3 0\nsample 4 0\nsample 5 1\n1\n");
  await slow.run();
  assert.equal(slow.report.initialization?.verified, true);
});

function handoff(clock: { now: number }, failure = "", duration = 10, remaining = sessionLimitMs) {
  const runtime = { identifier: "host.iOS-27-2", version: "27.2", isAvailable: true };
  const lease = { ...holder, udid: "A".repeat(36) };
  const target = {
    developer: "developer", sdk: runtime.version, runtime: runtime.identifier, started: clock.now - sessionLimitMs + remaining,
  };
  const session: Session = { phase: "build", queueMs: 100, generateExit: 0, buildExit: 0, buildMs: 500, tests: [], locations: [] };
  const cancel = new AbortController();
  const steps: string[] = [];
  const owner = { ...lease };
  if (failure === "cancel") cancel.abort();
  if (failure === "session") owner.session = "other";
  if (failure === "build") session.buildExit = 65;
  const read: NonNullable<Parameters<typeof verifyPostBuild>[4]> = async (argv, options) => {
    steps.push("list");
    assert.deepEqual(argv, candidateCommand(target.developer, ["/usr/bin/xcrun", "simctl", "list", "-j"]));
    assert.deepEqual(options.env, environment(target.developer));
    assert.equal(options.cwd, "/");
    assert.equal(options.input, undefined);
    assert.equal(options.timeout, Math.min(300_000, remaining));
    assert.equal(options.signal?.aborted, false);
    clock.now += duration;
    if (failure === "abort") cancel.abort();
    if (failure === "owner") owner.pid++;
    if (failure === "slot") owner.slot = "2";
    if (failure === "changed") owner.session = "other";
    if (failure === "error") throw new Error("private");
    if (failure === "malformed") return "private";
    if (failure === "runtime") runtime.identifier = "other.iOS-27-2";
    if (failure === "sdk") runtime.version = "27.1";
    const udid = failure === "device" ? "B".repeat(36) : lease.udid;
    const phone = {
      name: "iPhone 18 Pro", isAvailable: failure !== "unavailable", udid,
      state: failure === "state" ? "Shutdown" : "Booted",
      dataPath: failure === "path" ? "private" : join(account.home, "Library/Developer/CoreSimulator/Devices", udid, "data"),
    };
    const phones = failure === "missing" ? [] : [phone];
    if (failure === "duplicate") phones.push(phone);
    const runtimes = failure === "ambiguous" ? [runtime, runtime] : [runtime];
    return JSON.stringify({ runtimes, devices: { [runtime.identifier]: phones } });
  };
  async function run() {
    await verifyPostBuild(target, lease, session, cancel.signal, read, () => owner);
    const inspect = async () => {
      await observeQueue(cancel.signal, session, async () => {
        steps.push("status");
        const value = failure === "125" ? timeout : ready;
        const text = value.text.replace("(device)", "(" + lease.udid + ")");
        return { ...value, text, exit: failure === "124" ? 124 : value.exit };
      }, lease, () => owner);
      return { ...facts, udid: lease.udid };
    };
    const runner = hostedRunner({ ...facts, udid: lease.udid }, inspect, async () => {
      steps.push("test");
      return 0;
    });
    await runner.verify(facts.head, "hosted");
    steps.push("service");
    await reviewIOS(runner, facts.head, {
      kind: "hosted", stage: "test", selector: "AlfredUITests/ChatUITests", bundle: "result",
      pairing: async () => ({
        version: 1, server: "http://127.0.0.1:8787", access: { clientId: "app-dev.access", clientSecret: "synthetic" },
        device: { id: "abc234", token: "x".repeat(43) },
      }),
    });
  }
  return { run, session, steps };
}

test("one fresh restricted read precedes normal queue verification even on a slow device", async t => {
  const clock = { now: sessionLimitMs };
  t.mock.method(Date, "now", () => clock.now);
  for (const duration of [10, 234_000]) {
    const { run, session, steps } = handoff(clock, "", duration);
    await run();
    assert.deepEqual(steps, ["list", "status", "service", "status", "status", "status", "test"]);
    assert.deepEqual(session.postBuild, { elapsedMs: duration, verified: true });
    await assert.rejects(run());
    assert.equal(steps.length, 7);
  }
  for (const failure of ["124", "125"]) {
    const { run, session, steps } = handoff(clock, failure);
    await assert.rejects(run());
    assert.deepEqual(steps, failure === "125" ? ["list", "status", "status"] : ["list", "status"]);
    assert.equal(session.statusExit, Number(failure));
  }
});

test("a failed build, cancelled slot or unverified response cannot reach services or tests", async t => {
  const clock = { now: sessionLimitMs };
  t.mock.method(Date, "now", () => clock.now);
  for (const failure of ["build", "session", "cancel", "expired"]) {
    const { run, session, steps } = handoff(clock, failure, 10, failure === "expired" ? 0 : sessionLimitMs);
    await assert.rejects(run(), failure);
    assert.deepEqual(steps, []);
    assert.equal(session.buildExit, failure === "build" ? 65 : 0);
    assert.equal(session.buildMs, 500);
  }
  for (const failure of [
    "abort", "owner", "slot", "changed", "error", "malformed", "runtime", "sdk", "device", "unavailable",
    "state", "path", "missing", "duplicate", "ambiguous", "timeout", "overall",
  ]) {
    const duration = failure === "timeout" ? 300_001 : 10;
    const { run, session, steps } = handoff(clock, failure, duration, failure === "overall" ? 10 : sessionLimitMs);
    await assert.rejects(run(), failure);
    await assert.rejects(run());
    assert.deepEqual(steps, ["list"], failure);
    assert.deepEqual(session.postBuild, { elapsedMs: duration, verified: false });
    assert.equal(session.buildExit, 0);
    assert.equal(session.buildMs, 500);
    assert.equal(session.phase, "post-build");
    assert.ok(session.reason);
    if (failure === "timeout" || failure === "overall") assert.equal(session.reason, "post-build-timeout");
    assert.doesNotMatch(JSON.stringify(session), /private|AAAA|BBBB|original|developer/);
  }
});

test("missing queue integrity evidence blocks even the first observation", async () => {
  const progress: Diagnostic = {};
  await assert.rejects(status(import.meta.filename, "sdk", AbortSignal.timeout(1000), progress));
  assert.deepEqual(progress, { reason: "queue-integrity" });
});

test("a delayed observation dispatches the synthetic live test once and never replaces its failure", async () => {
  let reads = 0;
  let commands = 0;
  let pairings = 0;
  const progress: Diagnostic = {};
  const runner = hostedRunner(facts, async () => {
    const read = async () => ++reads === 3 ? timeout : ready;
    await observeQueue(AbortSignal.timeout(1000), progress, read, holder, () => holder);
    return facts;
  }, async () => {
    commands++;
    return 65;
  });
  await assert.rejects(reviewIOS(runner, facts.head, {
    kind: "hosted", stage: "test", profile: "openai", selector: "AlfredUITests/ChatUITests", bundle: "test",
    pairing: async () => {
      pairings++;
      return {
        version: 1, server: "http://127.0.0.1:8787", access: { clientId: "app-dev.access", clientSecret: "synthetic" },
        device: { id: "abc234", token: "x".repeat(43) },
      };
    },
  }), /status 65/);
  assert.equal(commands, 1);
  assert.equal(pairings, 1);
  assert.equal(reads, 4);
  assert.deepEqual(progress, { listTimeouts: 1 });
});

test("only a verified listing timeout permits one more observation for an idle or held queue", async () => {
  for (const prefix of [idle, busy]) {
    const lease = prefix === idle ? undefined : holder;
    const progress: Diagnostic = {};
    let reads = 0;
    const read = async () => {
      if (++reads === 1) return { ...timeout, text: prefix };
      return { ...ready, text: prefix + footer };
    };
    await observeQueue(AbortSignal.timeout(1000), progress, read, lease, () => holder);
    assert.equal(reads, 2);
    assert.deepEqual(progress, { listTimeouts: 1 });
    reads = 0;
    const stuck = async () => {
      reads++;
      return { ...timeout, text: prefix };
    };
    await assert.rejects(observeQueue(AbortSignal.timeout(1000), progress, stuck, lease, () => holder));
    assert.equal(reads, 2);
    assert.deepEqual(progress, { reason: "list-timeout", listTimeouts: 3, statusExit: 125 });
  }
});

test("cancellation, unknown failures and contradictory partial or complete observations block immediately", async () => {
  for (const observation of [
    { ...timeout, error: "private" }, { ...timeout, error: timeout.error + "extra" }, { ...timeout, exit: 124 },
    { ...timeout, text: "" }, { ...timeout, text: idle }, { ...timeout, text: busy + footer },
    { ...timeout, text: busy.replace("waiting (0)", "waiting (1)") }, { ...timeout, text: busy.replace("original", "other") },
    { ...ready, error: "private" }, { ...ready, text: busy }, { ...ready, text: ready.text + "private" },
    { ...ready, text: ready.text.replace("1h25m left", "reached: stopping the command") },
    { ...ready, text: ready.text.replace("(0):\nbooted", "(2):\nbooted") }, { ...ready, exit: 1 },
  ]) {
    const progress: Diagnostic = {};
    let reads = 0;
    const read = async () => ++reads === 1 ? observation : ready;
    await assert.rejects(observeQueue(AbortSignal.timeout(1000), progress, read, holder, () => holder));
    assert.equal(reads, 1);
    assert.ok(progress.reason);
    assert.doesNotMatch(JSON.stringify(progress), /private|extra|original|simq/);
  }
  for (const at of [0, 1, 2]) {
    const cancel = new AbortController();
    if (!at) cancel.abort();
    let reads = 0;
    const read = async () => {
      if (++reads === at) cancel.abort();
      return reads === 1 ? timeout : ready;
    };
    await assert.rejects(observeQueue(cancel.signal, {}, read, holder, () => holder));
    assert.equal(reads, at);
  }
});

test("an owner change during either read or a different final slot blocks dispatch and pairing", async () => {
  for (const drift of [{ pid: 56 }, { slot: "2" }, { session: "other" }, { udid: "other" }]) {
    for (const at of [1, 2]) {
      let reads = 0;
      const current = () => reads === at ? { ...holder, ...drift } : holder;
      const read = async () => ++reads === 1 ? timeout : ready;
      await assert.rejects(observeQueue(AbortSignal.timeout(1000), {}, read, holder, current));
      assert.equal(reads, at);
    }
  }
  for (const text of [idle + footer, ...["original", "slot 1", "pid 34", "(device)"].map(s => ready.text.replace(s, "other"))]) {
    let reads = 0;
    let requests = 0;
    const inspect = async () => {
      const read = async () => ++reads === 1 ? timeout : { ...ready, text };
      await observeQueue(AbortSignal.timeout(1000), {}, read, holder, () => holder);
      return facts;
    };
    const runner = hostedRunner(facts, inspect, async () => ++requests);
    await assert.rejects(reviewIOS(runner, facts.head, {
      kind: "hosted", stage: "test", profile: "openai", selector: "AlfredUITests/ChatUITests", bundle: "test",
      pairing: async () => ++requests,
    }));
    assert.equal(reads, 2);
    assert.equal(requests, 0);
  }
});

test("a failed push verification survives child termination and prevents the next group", async () => {
  const row: TestResult = {
    selector: "AlfredUITests/PushUITests/testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground",
    exit: null, done: false, serviceExit: null,
    elapsedMs: 0, mediaExit: null, pushes: [], bundle: null, locations: [],
  };
  const progress: Diagnostic = {};
  const commands: string[] = [];
  const runner = hostedRunner(facts, async () => {
    if (commands.length) {
      await observeQueue(AbortSignal.timeout(1000), progress, async () => ({ ...ready, text: idle + footer }), holder, () => holder);
    }
    return facts;
  }, async argv => {
    commands.push(argv[0]!);
    try {
      await runner.verify(facts.head, "hosted");
      commands.push("push");
      return 0;
    } finally {
      row.exit = 143;
    }
  }, progress);
  const dispatch = async () => {
    await dispatchTest(row, () => reviewIOS(runner, facts.head, {
      kind: "hosted", stage: "test", selector: row.selector, bundle: "result", pushDir: "push",
      pairing: async () => ({
        version: 1, server: "http://127.0.0.1:8787", access: { clientId: "app-dev.access", clientSecret: "synthetic" },
        device: { id: "abc234", token: "x".repeat(43) },
      }),
    }));
    commands.push("next");
  };
  await assert.rejects(dispatch());
  assert.deepEqual(commands, ["xcodebuild"]);
  assert.equal(row.exit, 143);
  assert.equal(progress.reason, "slot");
});
