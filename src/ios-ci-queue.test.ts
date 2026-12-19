import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewIOS } from "../scripts/review-ios.ts";
import { observeQueue, status } from "../scripts/ios-ci/host.ts";
import { hostedRunner } from "../scripts/ios-ci/session.ts";
import { dispatchTest } from "../scripts/ios-ci/slot.ts";
import type { Diagnostic, TestResult } from "../scripts/ios-ci/results.ts";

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
