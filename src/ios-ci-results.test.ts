import assert from "node:assert/strict";
import { test } from "node:test";
import { finishQueue } from "../scripts/ios-ci/cli.ts";
import { inventory, liveMatrix, matrix, selections, swiftCases } from "../scripts/ios-ci/inventory.ts";
import { aggregate, bundle, checkShard, diagnostics, type Report } from "../scripts/ios-ci/results.ts";

const source = inventory(".");
const identity = { base: "a".repeat(40), head: "b".repeat(40), run: "12", attempt: "1" };
const deviceId = "5FCB7183-D681-4558-BDB0-8F504CD75262";

function raw(ids: string[]) {
  const cases = ids.map(id => {
    const name = id.split("/").at(-1)! + "()";
    return { nodeType: "Test Case", name, nodeIdentifier: id.split("/").slice(1).join("/") + "()", result: "Passed" };
  });
  const ui = ids[0]?.startsWith("AlfredUITests/");
  const target = { nodeType: ui ? "UI test bundle" : "Unit test bundle", name: ui ? "AlfredUITests" : "AlfredTests", children: cases };
  const tree = { devices: [{ deviceId }], testNodes: [{ nodeType: "Test Plan", name: "Alfred", children: [target] }] };
  const counts = { passedTests: ids.length, failedTests: 0, skippedTests: 0, expectedFailures: 0 };
  const summary = {
    result: "Passed", totalTestCount: ids.length, ...counts, testFailures: [],
    devicesAndConfigurations: [{ device: { deviceId }, ...counts }],
  };
  return { cases, tree, summary };
}

function green(shard: string, mode: "full" | "cold" = "full"): Report {
  const tests = selections(source, mode, shard).map(({ selector, ids }, index) => {
    const { tree, summary } = raw(ids);
    const push = selector.includes("/PushUITests/");
    const media = selector.endsWith("/ShareUITests") ? { mediaExit: 0, mediaMs: 7 } : { mediaExit: null };
    return {
      selector, exit: 0, elapsedMs: 10, serviceExit: selector === "AlfredTests" ? null : 0,
      ...(push && index === 0 ? { validatorMs: 5 } : {}),
      ...media,
      pushes: push ? Array(selector.includes("FollowTheForeground") ? 5 : 1).fill(0) : [],
      done: push, bundle: bundle(tree, summary, ids, deviceId), locations: [],
    };
  });
  return {
    ...identity, mode, shard, model: "ui-fixture", started: 1234, elapsedMs: 10000, minimumFreeBytes: 10_000_000,
    phase: "complete", xcode: "27.2", sdk: "27.2", setupMs: 10, toolchainMs: 2, queueExit: 0, cleaned: true,
    initialization: { elapsedMs: 7, exit: 0, verified: true },
    session: {
      phase: "complete", queueMs: 100, generateExit: 0, buildExit: 0, buildMs: 300, locations: [], tests,
      postBuild: { elapsedMs: 23, verified: true },
    },
  };
}

const reports = matrix("full").map(key => green(key));
const cold = matrix("cold").map(key => green(key, "cold"));

test("live acceptance requires each paid group on one trusted SHA, with only the question Push method using Luna", () => {
  const main = { ...identity, base: identity.head };
  const rows = structuredClone(reports);
  const plan = liveMatrix(source);
  assert.deepEqual(plan.map(row => row.shard), matrix("full"));
  assert.deepEqual(plan.filter(row => row.live).map(row => row.shard), ["chat", "ideas", "documents", "commands", "notifications"]);
  const paid: string[] = [];
  for (const row of rows) {
    row.mode = "live";
    row.base = main.head;
    const all = selections(source, "live", row.shard);
    assert.deepEqual(all.flatMap(item => item.ids), selections(source, "full", row.shard).flatMap(item => item.ids));
    for (const [index, item] of all.entries()) {
      if (!item.live) continue;
      row.model = "gpt-6-luna";
      paid.push(item.selector);
      row.session!.tests[index]!.live = { model: row.model, requests: 8, answers: item.live.answers, stopped: item.live.stopped };
    }
  }
  assert.deepEqual(paid, [
    "AlfredUITests/ChatUITests", "AlfredUITests/TasksUITests", "AlfredUITests/ShareUITests",
    "AlfredUITests/AnnotationsUITests", "AlfredUITests/RunsUITests", "AlfredUITests/QuestionsUITests",
    "AlfredUITests/BotsUITests", "AlfredUITests/PushUITests/testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground",
  ]);
  const accepted = (values: unknown[]) => aggregate(main, source, "live", values).ok;
  assert.equal(accepted(rows), true);
  assert.equal(accepted([{ ...rows[0], session: { ...rows[0]!.session, postBuild: undefined } }, ...rows.slice(1)]), false);
  assert.equal(accepted([{ ...rows[0], initialization: null }, ...rows.slice(1)]), false);
  assert.equal(accepted(reports), false);
  assert.equal(aggregate(main, source, "full", rows).ok, false);
  assert.equal(aggregate(identity, source, "live", rows.map(row => ({ ...row, ...identity }))).ok, false);
  for (const selector of paid) {
    for (const change of [undefined, { model: "gpt-6.3-astra" }, { requests: 0 }, { answers: 0 }, { raw: "private" }]) {
      const changed = structuredClone(rows);
      const test = changed.flatMap(row => row.session!.tests).find(row => row.selector === selector)!;
      Object.assign(test, { live: change ? { ...test.live!, ...change } : undefined });
      assert.equal(accepted(changed), false, selector);
    }
  }
  for (const change of [{ attempt: "2" }, { head: identity.base }, { run: "13" }, { model: "ui-fixture" }]) {
    assert.equal(accepted(rows.map(row => row.shard === "chat" ? { ...row, ...change } : row)), false);
  }
  const misplaced = structuredClone(rows);
  const push = misplaced.find(row => row.shard === "notifications")!.session!.tests;
  push[0]!.live = push[1]!.live;
  assert.equal(accepted(misplaced), false);
  const questions = rows.flatMap(row => row.session!.tests).find(row => row.selector.endsWith("/QuestionsUITests"))!;
  assert.deepEqual(questions.live, { model: "gpt-6-luna", requests: 8, answers: 2, stopped: 1 });
  questions.live!.stopped = 0;
  assert.equal(accepted(rows), false);
});

test("the full plan covers both targets exactly once and cold trials stay independent", () => {
  assert.ok(source.groups.AlfredTests!.length >= 378);
  assert.equal(Object.keys(source.groups).length, 20);
  const ui = Object.values(source.groups).flat().filter(id => id.startsWith("AlfredUITests/"));
  assert.ok(ui.length >= 72);
  const all = matrix("full").flatMap(key => selections(source, "full", key));
  assert.deepEqual(all.flatMap(group => group.ids).sort(), Object.values(source.groups).flat().sort());
  assert.equal(all.filter(group => group.selector.includes("/PushUITests/")).length, 2);
  assert.deepEqual(all.find(group => group.selector.endsWith("/ChatSearchUITests"))?.seeds, ["--seed-bot", "--seed-chat"]);
  assert.equal(cold.length, 3);
  for (const report of cold) {
    assert.deepEqual(report.session!.tests.map(item => item.selector), ["AlfredTests", "AlfredUITests/SettingsUITests"]);
  }
  assert.equal(aggregate(identity, source, "cold", cold).ok, true);
  assert.equal(aggregate(identity, source, "full", cold).ok, false);
  assert.equal(aggregate(identity, source, "full", reports).ok, true);
});

test("Share runs first with both methods and preserves document seeds and live requirements", () => {
  for (const mode of ["full", "live"] as const) {
    const groups = selections(source, mode, "documents");
    assert.deepEqual(groups.map(group => group.selector), [
      "AlfredUITests/ShareUITests", "AlfredUITests/DocumentsUITests", "AlfredUITests/AnnotationsUITests",
    ]);
    assert.deepEqual(groups[0]!.ids, [
      "AlfredUITests/ShareUITests/testAPhotoSharedFromPhotosArrivesAsAMessageWithItsFile",
      "AlfredUITests/ShareUITests/testWithoutAPairingTheSheetAsksToPairFirst",
    ]);
    assert.deepEqual(groups.map(group => group.seeds), [[], ["--seed-documents"], ["--seed-documents"]]);
    const live = [{ answers: 1, stopped: 0 }, undefined, { answers: 2, stopped: 0 }];
    assert.deepEqual(groups.map(group => group.live), mode === "live" ? live : [undefined, undefined, undefined]);
  }
});

test("only a single successful Share import timed within its row and shard qualifies", () => {
  const report = green("documents");
  const tests = report.session!.tests;
  const share = tests.find(row => row.selector.endsWith("/ShareUITests"))!;
  const accepted = () => checkShard(identity, source, "full", "documents", report);
  const original = { ...share };
  for (const change of [
    { mediaMs: undefined }, { mediaMs: 0 }, { mediaMs: 11 }, { mediaMs: 300_001, elapsedMs: 320_000 },
    { mediaExit: undefined }, { mediaExit: null }, { mediaExit: 1 }, { mediaExit: 124 }, { mediaExit: 143 },
  ]) {
    Object.assign(share, original, change);
    report.elapsedMs = 400_000;
    assert.equal(accepted(), false);
  }
  Object.assign(share, original, { mediaMs: 234_000, elapsedMs: 240_000 });
  assert.equal(accepted(), true);
  report.elapsedMs = 200_000;
  assert.equal(accepted(), false);
  report.elapsedMs = 240_000;
  assert.equal(accepted(), false);
  report.elapsedMs = 400_000;
  tests.reverse();
  assert.equal(accepted(), false);
  tests.reverse();
  tests.push(share);
  assert.equal(accepted(), false);
  tests.pop();
  const documents = tests.find(row => row.selector.endsWith("/DocumentsUITests"))!;
  Object.assign(documents, { mediaMs: 1 });
  assert.equal(accepted(), false);
  documents.mediaExit = 0;
  assert.equal(accepted(), false);
});

test("an import timeout before XCTest retains the duration, exit and service cleanup", () => {
  const report = green("documents");
  const session = report.session!;
  const share = session.tests.find(row => row.selector.endsWith("/ShareUITests"))!;
  Object.assign(report, { phase: "session", elapsedMs: 350_000, queueExit: 1 });
  Object.assign(share, { mediaExit: 124, mediaMs: 300_025, elapsedMs: 305_000, exit: null, bundle: null });
  session.phase = "share";
  session.tests = [share];
  const result = aggregate(identity, source, "full", [report]);
  assert.equal(result.ok, false);
  assert.match(result.lines.join("\n"), /media 300025ms, exit 124/);
  assert.match(result.lines.join("\n"), /failed group AlfredUITests\/ShareUITests, exit null, service exit 0/);
});

test("only the first Push row requires a bounded validator startup inside its elapsed time", () => {
  const report = green("notifications");
  const tests = report.session!.tests;
  const first = tests[0]!;
  const accepted = () => checkShard(identity, source, "full", "notifications", report);
  report.elapsedMs = 120_000;
  first.elapsedMs = 40_000;
  for (const validatorMs of [undefined, 0, 40_001, 90_000, "private", { raw: "private" }]) {
    Object.assign(first, { validatorMs });
    assert.equal(accepted(), false);
    assert.doesNotMatch(aggregate(identity, source, "full", [report]).lines.join("\n"), /private/);
  }
  first.elapsedMs = 100_000;
  first.validatorMs = 90_000;
  assert.equal(accepted(), false);
  first.validatorMs = 32_000;
  assert.equal(accepted(), true);
  assert.match(aggregate(identity, source, "full", [report]).lines.join("\n"), /push startup 32000ms/);
  tests[1]!.validatorMs = 5;
  assert.equal(accepted(), false);
  const other = green("settings");
  other.session!.tests[0]!.validatorMs = 5;
  assert.equal(checkShard(identity, source, "full", "settings", other), false);
});

test("a validator timeout before dispatch survives cleanup without a send or raw output", async () => {
  const report = green("notifications");
  const session = report.session!;
  const row = session.tests[0]!;
  session.phase = "push";
  session.tests = [row];
  Object.assign(row, {
    validatorMs: undefined, elapsedMs: 90_100, exit: null, serviceExit: null, bundle: null, pushes: [], done: false,
    handoff: { phase: "startup", cause: "timeout", exit: 124, elapsedMs: 90_017, running: null },
  });
  Object.assign(report, { phase: "session", elapsedMs: 100_000, queueExit: 1, session: null });
  await finishQueue(report, JSON.stringify(session), source, async () => {});
  const result = aggregate(identity, source, "full", [report]);
  assert.equal(result.ok, false);
  assert.match(result.lines.join("\n"), /push startup timeout 90017ms, exit 124, test running null, sends 0/);
});

test("a push failure blocks a green row and keeps only fixed handoff evidence after cleanup", () => {
  const report = green("notifications");
  const row = report.session!.tests[0]!;
  const failure = { phase: "payload", cause: "timeout", elapsedMs: 5005, exit: 124, running: true };
  Object.assign(row, { handoff: failure });
  assert.equal(checkShard(identity, source, "full", "notifications", report), false);
  Object.assign(report, { phase: "cleanup", reason: "cleanup", cleaned: false, queueExit: 1 });
  Object.assign(row, { exit: 65, serviceExit: 1, elapsedMs: 6000, pushes: [], done: false, bundle: null });
  const summary = () => aggregate(identity, source, "full", [report]).lines.join("\n");
  assert.match(summary(), /push payload timeout 5005ms, exit 124, test running true/);
  assert.match(summary(), /exit 65, service exit 1/);
  assert.match(summary(), /controller reason cleanup/);
  for (const field of [
    { phase: "private" }, { cause: "private" }, { raw: "private" }, { exit: 256 }, { elapsedMs: -1 }, { running: 1 },
  ]) {
    Object.assign(row, { handoff: { ...failure, ...field } });
    assert.match(summary(), /notifications missing, duplicate or invalid report/);
    assert.doesNotMatch(summary(), /private/);
  }
});

test("toolchain discovery and initialization must both fit inside setup", () => {
  for (const rows of [cold, reports]) {
    const first = rows[0]!;
    const result = (toolchainMs: unknown) => aggregate(identity, source, first.mode, [
      { ...first, toolchainMs }, ...rows.slice(1),
    ]);
    const measured = result(2);
    assert.equal(measured.ok, true);
    assert.match(measured.lines.join("\n"), /toolchain 2ms/);
    for (const invalid of [undefined, null, "private", -1, 0, 0.5, 4, Number.MAX_SAFE_INTEGER + 1]) {
      const rejected = result(invalid);
      assert.equal(rejected.ok, false);
      assert.doesNotMatch(rejected.lines.join("\n"), /private/);
    }
  }
});

test("every shard requires verified initialization counted inside setup and wall time", () => {
  for (const rows of [cold, reports]) {
    const first = rows[0]!;
    const result = aggregate(identity, source, first.mode, rows);
    assert.equal(result.ok, true);
    assert.match(result.lines.join("\n"), /initialization 7ms, exit 0, verified true/);
    assert.equal(result.wallMs, 10000);
    for (const initialization of [
      undefined, null, {}, { exit: 0, verified: true }, { elapsedMs: 7, verified: true },
      { elapsedMs: 7, exit: 0 }, { elapsedMs: 7, exit: 0, verified: false },
      { elapsedMs: 7, exit: 124, verified: true }, { elapsedMs: 7, exit: null, verified: true },
      { elapsedMs: 11, exit: 0, verified: true }, { elapsedMs: 0, exit: 0, verified: true },
      { elapsedMs: 7, exit: 0, verified: true, raw: "private" },
    ]) {
      const invalid = aggregate(identity, source, first.mode, [{ ...first, initialization }, ...rows.slice(1)]);
      assert.equal(invalid.ok, false);
      assert.doesNotMatch(invalid.lines.join("\n"), /private/);
    }
    assert.equal(checkShard(identity, source, first.mode, first.shard, { ...first, elapsedMs: 9 }), false);
  }
});

test("each shard requires one verified post-build observation inside its own time budget", () => {
  for (const rows of [cold, reports]) {
    const first = rows[0]!;
    const session = first.session!;
    const result = (postBuild: unknown, elapsedMs = 400_000) => aggregate(identity, source, first.mode, [
      { ...first, elapsedMs, session: { ...session, postBuild } }, ...rows.slice(1),
    ]);
    const slow = { elapsedMs: 234_000, verified: true };
    assert.equal(result(slow).ok, true);
    for (const evidence of [
      undefined, null, {}, [slow, slow], { ...slow, verified: false }, { elapsedMs: 23 }, { verified: true },
      { ...slow, elapsedMs: 0 }, { ...slow, elapsedMs: 300_001 }, { ...slow, raw: "private" },
    ]) {
      const invalid = result(evidence);
      assert.equal(invalid.ok, false);
      assert.doesNotMatch(invalid.lines.join("\n"), /private/);
    }
    assert.equal(result(slow, slow.elapsedMs + first.setupMs + session.queueMs + session.buildMs).ok, false);
  }
});

test("a post-build timeout retains the successful build and reports no device details", () => {
  const first = cold[0]!;
  const session = {
    ...first.session, phase: "post-build", reason: "post-build-timeout", tests: [],
    postBuild: { elapsedMs: 300_021, verified: false },
  };
  const failed = { ...first, session, queueExit: 1, phase: "session", elapsedMs: 400_000 };
  const result = aggregate(identity, source, "cold", [failed, ...cold.slice(1)]);
  assert.equal(result.ok, false);
  const text = result.lines.join("\n");
  for (const part of ["build 300ms", "build exit 0", "stage session/post-build", "post-build 300021ms, verified false",
    "session reason post-build-timeout", "last none"]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes(deviceId));
});

test("failed initialization retains its own duration and exit without a test session", () => {
  const failed = {
    ...cold[0], phase: "initialization", reason: "queue-job", cleaned: false, queueExit: null, session: null,
    initialization: { elapsedMs: 7, exit: 124, verified: false },
  };
  const result = aggregate(identity, source, "cold", [failed, ...cold.slice(1)]);
  assert.equal(result.ok, false);
  assert.match(result.lines.join("\n"), /initialization 7ms, exit 124, verified false/);
  for (const reason of [
    "acquisition", "boot", "readiness", "shutdown", "shutdown-failed", "shutdown-timeout", "release", "extra-output", "private",
  ]) {
    const blocked = { ...failed, reason, initialization: { elapsedMs: 7, exit: 0, verified: false } };
    const result = aggregate(identity, source, "cold", [blocked, ...cold.slice(1)]);
    assert.equal(result.ok, false);
    const text = result.lines.join("\n");
    assert.doesNotMatch(text, /private/);
    if (reason !== "private") assert.ok(text.includes("controller reason " + reason), reason);
  }
});

test("unlisted classes, unsupported declarations and omitted groups cannot disappear from the inventory", () => {
  assert.throws(() => swiftCases("AlfredUITests", "final class OtherUITests: XCTestCase {\n    func testOne() {}\n}"));
  assert.throws(() => swiftCases("AlfredTests", "final class A: XCTestCase {\n    func testOne(\n    ) {}\n}"));
  assert.throws(() => swiftCases("AlfredTests", "@Test func something() {}"));
  const changed = structuredClone(source);
  const extra = swiftCases("AlfredUITests", "final class SettingsUITests: XCTestCase {\n    func testAnotherSetting() {}\n}");
  assert.deepEqual(extra, ["AlfredUITests/SettingsUITests/testAnotherSetting"]);
  changed.groups.SettingsUITests!.push(...extra);
  assert.equal(aggregate(identity, changed, "full", reports).ok, false);
  const revised = structuredClone(reports);
  const row = revised.find(report => report.shard === "settings")!.session!.tests[0]!;
  const ids = changed.groups.SettingsUITests!;
  const { tree, summary } = raw(ids);
  row.bundle = bundle(tree, { ...summary, devicesAndConfigurations: summary.devicesAndConfigurations[0] }, ids, deviceId);
  assert.equal(aggregate(identity, changed, "full", revised).ok, true);
  delete changed.groups.ChatUITests;
  assert.throws(() => matrix("full").flatMap(key => selections(changed, "full", key)));
});

test("an incomplete tree, a crash, a skip, a retry or inconsistent counts block acceptance", () => {
  const ids = source.groups.SettingsUITests!;
  const { tree, summary, cases } = raw(ids);
  const outcome = bundle(tree, summary, ids, deviceId);
  assert.equal(outcome?.cases.length, ids.length);
  const broken = (value: unknown) => {
    const report = structuredClone(cold[0]!);
    Object.assign(report.session!.tests[1]!, { bundle: value });
    assert.equal(checkShard(identity, source, "cold", report.shard, report), false);
  };
  broken(bundle(undefined, summary, ids, deviceId));
  broken(bundle(tree, undefined, ids, deviceId));
  broken(bundle(tree, summary, ids, "other"));
  broken(bundle(tree, summary, [], deviceId));
  for (const change of [
    { passedTests: 0 }, { totalTestCount: 1 }, { result: "Failed" }, { testFailures: [{}] },
    { expectedFailures: 1 }, { failedTests: 1 }, { skippedTests: 1 }, { devicesAndConfigurations: [] },
  ]) broken(bundle(tree, { ...summary, ...change }, ids, deviceId));
  for (const change of [
    { result: "Failed" }, { result: "Skipped" }, { nodeIdentifier: "Other/testWrong()" },
    { nodeIdentifier: cases[1]!.nodeIdentifier }, { result: "unknown" },
    { children: [{ nodeType: "Failure Message", name: "crash" }] },
    { children: [{ nodeType: "Repetition", name: "1", result: "Failed" }, { nodeType: "Repetition", name: "2", result: "Passed" }] },
  ]) {
    const sample = raw(ids);
    Object.assign(sample.cases[0]!, change);
    broken(bundle(sample.tree, sample.summary, ids, deviceId));
  }
  cases.pop();
  broken(bundle(tree, summary, ids, deviceId));
});

test("the aggregate rejects missing, duplicated, stale, interrupted or unsuccessful first passes", () => {
  const rejects = (rows: unknown[]) => assert.equal(aggregate(identity, source, "cold", rows).ok, false);
  rejects([]);
  rejects(cold.slice(1));
  rejects([...cold, cold[0]]);
  rejects([cold[1], cold[1], cold[2]]);
  for (const change of [
    { attempt: "2" }, { run: "13" }, { head: identity.base }, { base: identity.head }, { cleaned: false },
    { queueExit: 124 }, { session: null }, { model: "live" }, { phase: "queue" }, { sdk: null },
  ]) rejects([{ ...cold[0], ...change }, ...cold.slice(1)]);
  for (const change of [{ exit: 65 }, { exit: 124 }, { serviceExit: 1 }, { bundle: null }]) {
    const first = structuredClone(cold);
    Object.assign(first[0]!.session!.tests[1]!, change);
    rejects(first);
    rejects([...first, cold[0]]);
  }
  const missing = structuredClone(cold);
  missing[0]!.session!.tests.pop();
  rejects(missing);
  for (const selector of ["ShareUITests", "PushUITests"]) {
    const rows = structuredClone(reports);
    const test = rows.flatMap(row => row.session!.tests).find(item => item.selector.includes(selector))!;
    test.mediaExit = null;
    test.done = false;
    assert.equal(aggregate(identity, source, "full", rows).ok, false);
  }
});

test("setup and session failures report fixed reasons and never qualify as successful runs", () => {
  for (const reason of ["runtime", "simulator", "executor", "policy", "boundary", "source", "session", "private detail"]) {
    const rows = structuredClone(cold);
    const row = rows[0]!;
    const setup = reason === "runtime" || reason === "simulator";
    const target = setup ? row : row.session!;
    Object.assign(target, { reason });
    assert.equal(aggregate(identity, source, "cold", rows).ok, false);
    target.phase = setup ? "toolchain" : "isolation";
    const result = aggregate(identity, source, "cold", rows);
    assert.equal(result.ok, false);
    const text = result.lines.join("\n");
    assert.doesNotMatch(text, /private detail/);
    if (reason !== "private detail") assert.ok(text.includes("reason " + reason), reason);
  }
});

test("only verified evidence survives cleanup failure and the original queue exit cannot be replaced", async () => {
  const valid = cold[0]!.session!;
  const unknown = { ...valid, locations: ["private.swift:1"] };
  for (const text of ["", "{", JSON.stringify(unknown), JSON.stringify({ ...valid, extra: "private" }), JSON.stringify(valid)]) {
    for (const fail of [false, true]) {
      const report: Report = { ...cold[0]!, queueExit: 125, cleaned: false, session: null };
      let cleans = 0;
      const result = finishQueue(report, text, source, async () => {
        cleans++;
        if (fail) {
          report.reason = "status";
          throw new Error("private");
        }
      });
      const known = text === JSON.stringify(valid);
      if (fail || !known) await assert.rejects(result);
      else await result;
      assert.equal(cleans, 1);
      assert.equal(report.queueExit, 125);
      assert.deepEqual(report.session, known ? valid : null);
      assert.doesNotMatch(JSON.stringify(report), /private/);
      if (fail) assert.equal(report.phase, "cleanup");
      else assert.equal(report.reason, known || !text ? "queue-job" : "evidence");
      assert.equal(checkShard(identity, source, "cold", report.shard, report), false);
    }
  }
});

test("a cleanup failure retains the session failure, last group and both sets of queue observations", () => {
  const rows = structuredClone(cold);
  const row = rows[0]!;
  const session = row.session!;
  Object.assign(row, { phase: "cleanup", reason: "status-timeout", statusExit: 124, cleaned: false, queueExit: 1, listTimeouts: 1 });
  Object.assign(session, { phase: "queue", reason: "slot", statusExit: 0, listTimeouts: 2 });
  session.tests[1]!.exit = null;
  session.tests[1]!.bundle = null;
  const result = aggregate(identity, source, "cold", rows);
  assert.equal(result.ok, false);
  const text = result.lines.join("\n");
  for (const part of [
    "stage cleanup/queue", "queue exit 1", "build exit 0", "reason status-timeout", "reason slot",
    "status exit 124", "status exit 0", "list timeouts 3", "last AlfredUITests/SettingsUITests", "groups passed 1/2",
  ]) assert.ok(text.includes(part), part);
  for (const change of [{ statusExit: 256 }, { listTimeouts: -1 }, { reason: "private" }, { raw: "private" }]) {
    const bad = { ...session, ...change };
    const invalid = aggregate(identity, source, "cold", [{ ...row, session: bad }, ...rows.slice(1)]);
    assert.equal(invalid.ok, false);
    assert.doesNotMatch(invalid.lines.join("\n"), /private/);
  }
});

test("a recovered listing timeout remains visible and cannot override a failed job or first test", () => {
  const rows = structuredClone(cold);
  const first = rows[0]!;
  Object.assign(first.session!, { listTimeouts: 1 });
  const recovered = aggregate(identity, source, "cold", rows);
  assert.equal(recovered.ok, true);
  assert.match(recovered.lines.join("\n"), /list timeouts 1/);
  for (const change of [{ statusExit: 125 }, { queueExit: 124 }, { session: null }]) {
    assert.equal(checkShard(identity, source, "cold", first.shard, { ...first, ...change }), false);
  }
  first.session!.tests[0]!.exit = 65;
  const failed = aggregate(identity, source, "cold", rows);
  assert.equal(failed.ok, false);
  assert.match(failed.lines.join("\n"), /failed group AlfredTests.*exit 65/);
});

test("only public Swift source locations and known test names survive diagnostics", () => {
  const text = "private/SettingsUITests.swift:430:12: error: private payload\nunknown.swift:1: error: private";
  assert.deepEqual(diagnostics(text, source), ["SettingsUITests.swift:430"]);
  const ids = source.groups.SettingsUITests!;
  const { tree, summary, cases } = raw(ids);
  Object.assign(cases[0]!, { name: "private payload", details: "private", result: "Failed" });
  assert.doesNotMatch(JSON.stringify(bundle(tree, summary, ids, deviceId)), /private/);
  const rows = structuredClone(reports);
  rows[0]!.session!.locations = ["private.swift:1"];
  const result = aggregate(identity, source, "full", rows);
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
