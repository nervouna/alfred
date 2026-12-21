import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewIOS } from "../scripts/review-ios.ts";
import { checkQueue, digest, environment, prepareWorkspace, toolchain, verifyPostBuild, waitForDevice } from "../scripts/ios-ci/host.ts";
import { account, boundaryProof, candidateCommand, invocation } from "../scripts/ios-ci/isolation.ts";
import { eventIdentity, hostedRunner, type Facts } from "../scripts/ios-ci/session.ts";
import { drivePush, withFixture, type Service } from "../scripts/ios-ci/driver.ts";
import { output, start } from "../scripts/ios-ci/process.ts";
import { inventory, matrix, selections } from "../scripts/ios-ci/inventory.ts";
import { dispatchTest, importMedia, prepareFixture } from "../scripts/ios-ci/slot.ts";
import type { Session, TestResult } from "../scripts/ios-ci/results.ts";

const sha = "a".repeat(40);
const identity = { base: "b".repeat(40), head: sha, run: "11", attempt: "1" };
const facts: Facts = { ...identity, session: "abc", udid: "device", source: "snapshot", controller: "trusted", queue: true, isolated: true, scratch: true, boundary: "verified" };
const pairing = {
  version: 1, server: "http://127.0.0.1:8787", access: { clientId: "app-dev.access", clientSecret: "synthetic" },
  device: { id: "abc234", token: "x".repeat(43) },
};
const prepare = { kind: "hosted", stage: "prepare" } as const;

test("the private controller and the test principal stay distinct on verification and dispatch", async () => {
  const owner = { uid: 501, ino: 22, mode: 0o40700 };
  const proof = { owner: 501, executor: account.uid, denied: true, protected: [owner] };
  const boundary = boundaryProof(proof);
  for (const drift of [
    { owner: account.uid }, { executor: 501 }, { denied: false }, { protected: [] },
    { protected: [{ ...owner, uid: account.uid }] }, { protected: [{ ...owner, mode: 0o40755 }] },
    { protected: [{ ...owner, ino: 23 }] },
  ]) {
    for (const at of [1, 2]) {
      let times = 0;
      const runner = hostedRunner({ ...facts, boundary }, async () => {
        const current = ++times === at ? { ...proof, ...drift } : proof;
        return { ...facts, boundary: boundaryProof(current) };
      }, async () => assert.fail("isolation changed"));
      await assert.rejects(reviewIOS(runner, sha, prepare));
    }
  }
});

test("generation, signed builds and simulator commands always use the scratch account and its USER", () => {
  for (const tool of ["/opt/homebrew/bin/xcodegen", "/usr/bin/xcodebuild", "/usr/bin/xcrun"]) {
    const command = candidateCommand("/Applications/Xcode.app/Contents/Developer", [tool, "check"]);
    assert.ok(command.includes("USER=" + account.name));
    assert.ok(command.includes("HOME=" + account.home));
    assert.ok(command.includes("asuser"));
    assert.ok(command.includes("-i"));
    assert.equal(command[command.indexOf("-u") + 1], account.name);
    assert.deepEqual(command.slice(-2), [tool, "check"]);
    const entry = invocation("sdk", "/temporary/app", [tool, "check"], {});
    assert.ok(entry.argv.includes("USER=" + account.name));
    assert.ok(entry.argv.includes("/temporary/app"));
    assert.equal(entry.input, undefined);
  }
  const extra = { TEST_RUNNER_ALFRED_PAIRING: "synthetic" };
  assert.throws(() => invocation("sdk", "/temporary/app", ["xcodebuild", "build-for-testing"], extra));
  const test = invocation("sdk", "/temporary/app", ["xcodebuild", "test-without-building"], extra);
  assert.equal(test.input, "synthetic\n");
  assert.ok(!test.argv.join(" ").includes("synthetic"));
});

test("only the two empty Xcode package directories are prepared before the source freezes", t => {
  const root = mkdtempSync(join(tmpdir(), "workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kit = join(root, "ios/AlfredKit");
  mkdirSync(kit, { recursive: true });
  const manifest = join(kit, "Package.swift");
  writeFileSync(manifest, "original");
  const original = digest(root, "base");
  const workspace = join(kit, ".swiftpm/xcode");
  const prepared = prepareWorkspace(root, original);
  assert.notEqual(original, prepared.base);
  assert.deepEqual(prepareWorkspace(root, prepared.base), prepared);
  assert.throws(() => prepareWorkspace(root, original));
  rmSync(workspace, { recursive: true });
  assert.notEqual(digest(root, "source"), prepared.source);
  mkdirSync(workspace);
  assert.equal(digest(root, "source"), prepared.source);
  const dependencies = join(root, "node_modules");
  mkdirSync(dependencies);
  assert.throws(() => prepareWorkspace(root, prepared.base));
  assert.notEqual(digest(root, "source"), prepared.source);
  rmSync(dependencies, { recursive: true });
  for (const file of [join(workspace, "state"), join(kit, ".swiftpm/dependency")]) {
    writeFileSync(file, "new");
    assert.notEqual(digest(root, "source"), prepared.source);
    assert.throws(() => prepareWorkspace(root, digest(root, "base")));
    rmSync(file);
  }
  writeFileSync(manifest, "changed");
  assert.notEqual(digest(root, "source"), prepared.source);
  assert.throws(() => prepareWorkspace(root, prepared.base));
  rmSync(workspace, { recursive: true });
  symlinkSync(kit, workspace);
  assert.throws(() => digest(root, "source"));
  assert.throws(() => prepareWorkspace(root, prepared.base));
});

function simulator(version: string, udid = "A".repeat(36)) {
  const runtime = { identifier: "host.iOS-" + version.replace(".", "-"), isAvailable: true, version };
  const phone = {
    name: "iPhone 18 Pro", udid, isAvailable: true, state: "Shutdown",
    dataPath: join(account.home, "Library/Developer/CoreSimulator/Devices", udid, "data"),
  };
  const ready = { runtimes: [runtime], devices: { [runtime.identifier]: [phone] } };
  return { runtime, phone, ready };
}

function families(version: string) {
  const { runtime, phone } = simulator(version);
  const proType = { name: phone.name, identifier: "pro" };
  const duoType = { name: "iPhone Duo", identifier: "duo" };
  const pro = { ...runtime, supportedDeviceTypes: [proType] };
  const duo = { ...runtime, identifier: "other." + runtime.identifier, supportedDeviceTypes: [duoType] };
  const target = { ...phone, deviceTypeIdentifier: proType.identifier };
  const other = { ...simulator(version, "B".repeat(36)).phone, name: duoType.name, deviceTypeIdentifier: duoType.identifier };
  const devices = { [pro.identifier]: [target], [duo.identifier]: [other] };
  return { pro, duo, target, other, devices };
}

test("same-version simulator families select the only supported phone in either order", async () => {
  const { pro, duo, target, devices } = families("27.2");
  for (const runtimes of [[duo, pro], [pro, duo]]) {
    const scan = discovery([{ runtimes, devices: {} }, { runtimes, devices }]);
    const selected = await scan.run();
    assert.equal(selected.runtime, pro.identifier);
    assert.equal(selected.udid, target.udid);
    assert.deepEqual(scan.lists, ["27.2", "27.2"]);
  }
  const fallback = simulator("27.0", "C".repeat(36));
  const both = { runtimes: [duo, fallback.runtime, pro], devices: { ...fallback.ready.devices, ...devices } };
  assert.equal((await discovery([both]).run()).sdk, "27.2");
});

test("confirmation under the selected Xcode rejects conflicting family data without a second choice", async () => {
  const { pro, duo, target, other, devices } = families("27.0");
  const runtimes = [pro, duo];
  const initial = { runtimes: [duo, pro], devices };
  const confirmed = discovery([initial, { runtimes, devices }]);
  assert.equal((await confirmed.run()).runtime, pro.identifier);
  assert.deepEqual(confirmed.lists, ["27.2", "27.0"]);
  const rival = { ...pro, identifier: duo.identifier };
  const second = { ...other, name: target.name, deviceTypeIdentifier: target.deviceTypeIdentifier };
  const missing = { ...duo, supportedDeviceTypes: undefined };
  const onlyPro = { [pro.identifier]: [target] };
  const conflict = { name: other.name, identifier: target.deviceTypeIdentifier };
  for (const invalid of [
    { runtimes: [pro, pro, duo], devices },
    { runtimes: [pro, { ...duo, identifier: pro.identifier }], devices: onlyPro },
    { runtimes: [pro, missing], devices: onlyPro },
    { runtimes: [missing, pro], devices },
    { runtimes: [pro, { ...duo, supportedDeviceTypes: [] }], devices: onlyPro },
    { runtimes: [pro, { ...duo, supportedDeviceTypes: [{}] }], devices: onlyPro },
    { runtimes: [pro, rival], devices: onlyPro },
    { runtimes: [pro, rival], devices: { ...devices, [rival.identifier]: [second] } },
    { runtimes: [{ ...pro, supportedDeviceTypes: [...pro.supportedDeviceTypes, conflict] }, duo], devices },
    { runtimes, devices: { ...devices, [duo.identifier]: [second] } },
    { runtimes, devices: { ...devices, [pro.identifier]: [{ ...target, deviceTypeIdentifier: "duo" }] } },
    { runtimes, devices: { ...devices, [pro.identifier]: [target, second] } },
    { runtimes, devices: { ...devices, [pro.identifier]: [{ ...target, udid: "invalid" }] } },
  ]) {
    const first = discovery([invalid, initial, initial]);
    await assert.rejects(first.run());
    assert.deepEqual(first.lists, ["27.2"]);
    const changed = discovery([initial, invalid, initial]);
    await assert.rejects(changed.run());
    assert.deepEqual(changed.lists, ["27.2", "27.0"]);
  }
});

test("the post-build read requires the same booted phone and family", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { pro, duo, target, other } = families("27.2");
  const slot = { developer: "developer", sdk: pro.version, runtime: pro.identifier, started: now };
  const lease = { pid: 34, slot: "1", session: "session", udid: target.udid };
  const phone = { ...target, state: "Booted" };
  const runtimes = [duo, pro];
  const devices = { [duo.identifier]: [other], [pro.identifier]: [phone] };
  const ready = { runtimes, devices };
  const changed = { ...pro, identifier: "new." + pro.identifier };
  for (const scan of [
    ready,
    { runtimes: [duo, pro, pro], devices },
    { runtimes: [duo, changed], devices: { [changed.identifier]: [phone] } },
    { runtimes, devices: { ...devices, [pro.identifier]: [phone, phone] } },
    { runtimes, devices: { ...devices, [pro.identifier]: [{ ...phone, deviceTypeIdentifier: "duo" }] } },
    { runtimes, devices: { ...devices, [duo.identifier]: [phone] } },
  ]) {
    const session: Session = { phase: "build", queueMs: 1, generateExit: 0, buildExit: 0, buildMs: 1, tests: [], locations: [] };
    const read = async () => {
      now++;
      return JSON.stringify(scan);
    };
    const verify = verifyPostBuild(slot, lease, session, AbortSignal.timeout(1000), read, () => lease);
    if (scan === ready) await verify;
    else await assert.rejects(verify);
    assert.deepEqual(session.postBuild, { elapsedMs: 1, verified: scan === ready });
  }
});

test("initial discovery waits for the requested runtime and phone, but never accepts an unverified device", async () => {
  const { runtime, phone, ready } = simulator("27.2");
  const { udid } = phone;
  const scans = [{ runtimes: [], devices: {} }, { runtimes: [runtime], devices: {} }, ready];
  const signal = AbortSignal.timeout(1000);
  const progress = {};
  const targets = [{ sdk: "27.2" }];
  const found = await waitForDevice(targets, "Shutdown", signal, async () => scans.shift()!, progress, 1);
  assert.deepEqual(found, { sdk: "27.2", udid, runtime: runtime.identifier });
  assert.deepEqual(progress, {});
  for (const phones of [[phone, phone], [{ ...phone, dataPath: "wrong" }], [{ ...phone, state: "Booted" }]]) {
    const list = async () => ({ runtimes: [runtime], devices: { [runtime.identifier]: phones } });
    await assert.rejects(waitForDevice(targets, "Shutdown", signal, list, progress, 1));
  }
  const absent = async () => ({ runtimes: [], devices: {} });
  await assert.rejects(waitForDevice(targets, "Booted", signal, absent));
  await assert.rejects(waitForDevice(targets, "Shutdown", AbortSignal.timeout(30), absent, progress, 1));
  assert.deepEqual(progress, { reason: "runtime" });
});

function discovery(scans: unknown[], versions: Record<string, string> = {}) {
  const cancel = new AbortController();
  const names = ["Xcode_27.0.app", "Xcode_27.2.app", "Xcode_27.3.app", "Xcode_26.4.app"];
  const lists: string[] = [];
  const signals = new Set<AbortSignal>();
  const read: typeof output = async (argv, options) => {
    const developer = options.env.DEVELOPER_DIR!;
    const version = /Xcode_(27\.\d)\.app/.exec(developer)?.[1];
    assert.ok(version);
    assert.deepEqual(options.env, environment(developer));
    if (argv[0] === "/usr/bin/xcodebuild") return "Xcode " + version + "\nBuild version test";
    if (argv[0] === "/usr/bin/xcrun") {
      assert.deepEqual(argv.slice(1), ["--sdk", "iphonesimulator", "--show-sdk-version"]);
      return versions[version] ?? version;
    }
    assert.deepEqual(argv, candidateCommand(developer, ["/usr/bin/xcrun", "simctl", "list", "-j"]));
    assert.equal(options.timeout, 120_000);
    signals.add(options.signal!);
    lists.push(version);
    assert.ok(scans.length);
    const scan = scans.shift();
    if (scan === "abort") cancel.abort();
    return JSON.stringify(scan);
  };
  const run = () => toolchain(cancel.signal, {}, names, read, 1);
  return { lists, signals, run, cancel };
}

test("one discovery window uses a ready fallback immediately and checks it under its own Xcode", async () => {
  const { ready, phone, runtime } = simulator("27.0");
  const fallback = discovery([ready, ready]);
  assert.deepEqual(await fallback.run(), {
    developer: "/Applications/Xcode_27.0.app/Contents/Developer", xcode: "27.0", sdk: "27.0",
    udid: phone.udid, runtime: runtime.identifier,
  });
  assert.deepEqual(fallback.lists, ["27.2", "27.0"]);
  assert.equal(fallback.signals.size, 1);

  const preferred = simulator("27.2", "B".repeat(36));
  const both = { runtimes: [...ready.runtimes, preferred.runtime], devices: { ...ready.devices, ...preferred.ready.devices } };
  const late = discovery([{ runtimes: [], devices: {} }, { runtimes: both.runtimes, devices: {} }, both]);
  assert.equal((await late.run()).udid, preferred.phone.udid);
  assert.deepEqual(late.lists, ["27.2", "27.2", "27.2"]);
  assert.equal(late.signals.size, 1);
  const actual = discovery([both, both], { "27.2": "26.4", "27.3": "27.2" });
  const selected = await actual.run();
  assert.deepEqual([selected.xcode, selected.sdk, selected.udid], ["27.3", "27.2", preferred.phone.udid]);
});

test("a failed discovery or changed handoff never retries another toolchain", async () => {
  const { runtime, phone, ready } = simulator("27.0");
  const other = simulator("27.0", "B".repeat(36));
  const stale = { ...runtime, identifier: "other.iOS-27-0" };
  for (const invalid of [
    { runtimes: [runtime, runtime], devices: ready.devices },
    { runtimes: [runtime], devices: { [runtime.identifier]: [phone, other.phone] } },
    { runtimes: [runtime], devices: { [runtime.identifier]: [{ ...phone, dataPath: "wrong" }] } },
    { runtimes: [runtime], devices: { [runtime.identifier]: [{ ...phone, state: "Booted" }] } },
    "abort",
  ]) {
    const attempt = discovery([invalid, ready, ready]);
    await assert.rejects(attempt.run());
    assert.deepEqual(attempt.lists, ["27.2"]);
  }
  for (const invalid of [
    other.ready, { runtimes: [stale], devices: { [stale.identifier]: [phone] } },
    { runtimes: [], devices: {} }, "abort",
  ]) {
    const attempt = discovery([ready, invalid, ready]);
    await assert.rejects(attempt.run());
    assert.deepEqual(attempt.lists, ["27.2", "27.0"]);
  }
});

test("absent SDKs share one 150 second deadline and cancellation stops even the first probe", async t => {
  const cancelled = discovery([]);
  cancelled.cancel.abort();
  await assert.rejects(cancelled.run());
  assert.deepEqual(cancelled.lists, []);
  const durations: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    durations.push(ms);
    return timeout(20);
  });
  const missing = discovery(Array(100).fill({ runtimes: [], devices: {} }));
  await assert.rejects(missing.run(), { name: /AbortError|TimeoutError/ });
  assert.deepEqual(durations, [150_000]);
  assert.equal(missing.signals.size, 1);
  assert.ok(missing.lists.every(version => version === "27.2"));
});

test("a snapshot cannot drift, import links or hide changed controller dependencies", t => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "Test.swift");
  writeFileSync(path, "version 1");
  const source = digest(root, "source");
  writeFileSync(path, "version 2");
  assert.notEqual(digest(root, "source"), source);
  const base = digest(root, "base");
  const dependencies = join(root, "node_modules");
  mkdirSync(dependencies);
  const tool = join(dependencies, "tool");
  writeFileSync(tool, "public");
  symlinkSync("tool", join(dependencies, "bin"));
  const controller = digest(root, "controller");
  writeFileSync(tool, "changed");
  assert.equal(digest(root, "base"), base);
  assert.notEqual(digest(root, "controller"), controller);
  assert.throws(() => digest(root, "source"));
  symlinkSync(path, join(dependencies, "other"));
  assert.throws(() => digest(root, "controller"));
});

test("an ancestor alias preserves the snapshot but the root and generated inputs cannot be links", t => {
  const root = mkdtempSync(join(tmpdir(), "alias-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const controller = join(root, "actual", "controller");
  const deps = join(controller, "node_modules");
  mkdirSync(deps, { recursive: true });
  const alias = join(root, "alias");
  symlinkSync("actual", alias);
  const viaAlias = join(alias, "controller");
  writeFileSync(join(deps, "tool"), "public");
  symlinkSync("tool", join(deps, "bin"));
  assert.equal(digest(viaAlias, "controller"), digest(controller, "controller"));
  symlinkSync("controller", join(alias, "other"));
  assert.throws(() => digest(join(alias, "other"), "controller"));
  const files = ["Alfred/Alfred.entitlements", "Alfred/Info.plist", "AlfredMac/Info.plist",
    "AlfredShare/AlfredShare.entitlements", "AlfredShare/Info.plist", "Alfred.xcodeproj/project.pbxproj",
    "Alfred.xcodeproj/xcshareddata/xcschemes/Alfred.xcscheme"];
  for (const file of files) {
    const path = join(controller, "ios", file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "generated");
  }
  assert.equal(digest(viaAlias, "generated"), digest(controller, "generated"));
  const project = join(controller, "ios/Alfred.xcodeproj/project.pbxproj");
  const generated = digest(controller, "generated");
  writeFileSync(project, "changed");
  assert.notEqual(digest(controller, "generated"), generated);
  const plist = join(controller, "ios", "Alfred", "Info.plist");
  rmSync(plist);
  symlinkSync("Alfred.entitlements", plist);
  assert.throws(() => digest(viaAlias, "generated"));
  symlinkSync("../ios/Alfred/Info.plist", join(deps, "outside"));
  assert.throws(() => digest(viaAlias, "controller"));
});

test("a change after the build prevents the first test from running", async () => {
  for (const drift of [{ source: "changed" }, { isolated: false }, { session: "other" }, { udid: "other" }]) {
    let built = false;
    const progress = {};
    const runner = hostedRunner(facts, async () => built ? { ...facts, ...drift } : facts, async argv => {
      assert.equal(built, false);
      built = argv[1] === "build-for-testing";
      return 0;
    }, progress);
    await reviewIOS(runner, sha, prepare);
    assert.equal(built, true);
    await assert.rejects(reviewIOS(runner, sha, {
      kind: "hosted", stage: "test", selector: "AlfredTests", bundle: "/tmp/unit.xcresult",
    }), /runner verification failed/);
    assert.deepEqual(progress, { reason: "source" in drift ? "source" : "session" });
  }
});

test("the pinned queue must show this process and device until it releases the slot", () => {
  const holder = { pid: 34, session: "session", slot: "1", udid: "device" };
  const idle = "slots (2):\n  slot 1: free\n  slot 2: free\nwaiting (0):\nbooted simulators no slot holds (0):";
  const busy = idle.replace("slot 1: free", [
    "slot 1: pid 34, running since 09:32:40 (1m)", "    session: session", "    device:  iPhone 18 Pro (device)",
    "    cwd:     /controller", "    command: node slot.ts", "    limit:   1h26m, 1h25m left",
  ].join("\n"));
  checkQueue(idle);
  checkQueue(busy, holder);
  assert.throws(() => checkQueue(idle, holder));
  assert.throws(() => checkQueue(busy));
  for (const change of [{ pid: 123 }, { session: "other" }, { udid: "other" }, { slot: "2" }]) {
    assert.throws(() => checkQueue(busy, { ...holder, ...change }));
  }
  for (const line of ["slot 1: free", "session: other", "device:  iPhone 18 Pro (other)", "waiting (1):", "unclassified"]) {
    assert.throws(() => checkQueue(busy + "\n" + line, holder));
    assert.throws(() => checkQueue(idle + "\n" + line));
  }
});

test("events bind both revisions and the workflow attempt without using mutable refs", () => {
  const repo = { full_name: "nervouna/alfred", private: false };
  const env = {
    GITHUB_REPOSITORY: repo.full_name, GITHUB_EVENT_NAME: "pull_request", GITHUB_RUN_ID: "11",
    GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: sha, GITHUB_REF: "refs/heads/main",
  };
  const base = { sha: identity.base, ref: "main", repo };
  const pull_request = { base, head: { sha, repo } };
  assert.deepEqual(eventIdentity(env, { pull_request }), identity);
  assert.throws(() => eventIdentity(env, { pull_request: { base, head: { sha: "abc", repo } } }));
  assert.throws(() => eventIdentity(env, { pull_request: { base, head: { sha, repo: { ...repo, full_name: "other" } } } }));
  for (const name of ["push", "workflow_dispatch"]) {
    const main = { ...env, GITHUB_EVENT_NAME: name };
    assert.deepEqual(eventIdentity(main, {}), { ...identity, base: sha });
    assert.throws(() => eventIdentity({ ...main, GITHUB_REF: "refs/heads/other" }, {}));
  }
  assert.throws(() => eventIdentity({ ...env, GITHUB_EVENT_NAME: "pull_request_target" }, { pull_request }));
});

test("the queue, live device, trusted base, source and session must survive through dispatch", async () => {
  for (const changed of [
    { isolated: false }, { scratch: false }, { queue: false }, { session: "new" }, { udid: "" },
    { head: identity.base }, { source: "changed" }, { controller: "other" }, { attempt: "2" },
  ]) {
    let checks = 0;
    const runner = hostedRunner(facts, async () => ++checks === 1 ? facts : { ...facts, ...changed }, async () => assert.fail("changed session ran"));
    await assert.rejects(reviewIOS(runner, sha, prepare));
  }
  let calls = 0;
  const runner = hostedRunner(facts, async () => ({ ...facts, queue: calls === 0 }), async () => ++calls - 1);
  await assert.rejects(reviewIOS(runner, sha, prepare));
  assert.equal(calls, 1);
});

test("one signed build feeds independent tests, adding media only for Share and pairing only to UI", async () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const runner = hostedRunner(facts, async () => facts, async (argv, env) => {
    calls.push({ argv, env });
    return 0;
  });
  await reviewIOS(runner, sha, prepare);
  const test = { kind: "hosted", stage: "test", bundle: "/tmp/unit.xcresult", selector: "AlfredTests" } as const;
  await reviewIOS(runner, sha, test);
  const share = { ...test, selector: "AlfredUITests/ShareUITests", pairing: async () => pairing };
  await reviewIOS(runner, sha, share);
  assert.deepEqual(calls.map(call => call.argv.slice(0, 2)), [
    ["xcodegen", "generate"], ["xcodebuild", "build-for-testing"], ["xcodebuild", "test-without-building"],
    ["xcrun", "simctl"], ["xcodebuild", "test-without-building"],
  ]);
  assert.deepEqual(calls[1]!.argv, [
    "xcodebuild", "build-for-testing", "-project", "ios/Alfred.xcodeproj", "-scheme", "Alfred",
    "-destination", "id=device", "-derivedDataPath", "ios/build", "-parallel-testing-enabled", "NO", "-jobs", "2",
  ]);
  for (const { argv } of calls.slice(2)) assert.ok(!argv.includes("-jobs"));
  assert.ok(calls[3]!.argv.includes("addmedia"));
  for (const { argv, env } of calls.slice(0, -1)) {
    assert.deepEqual(env, {});
    assert.ok(!argv.includes("CODE_SIGNING_ALLOWED=NO"));
  }
  assert.equal(calls.at(-1)!.env.TEST_RUNNER_ALFRED_PAIRING, JSON.stringify(pairing));
  for (const { argv } of calls.filter(call => call.argv[0] === "xcodebuild")) {
    assert.equal(argv[argv.indexOf("-parallel-testing-enabled") + 1], "NO");
  }
  const failed = hostedRunner(facts, async () => facts, async () => 65);
  await assert.rejects(reviewIOS(failed, sha, share), /65/);
  await assert.rejects(reviewIOS(runner, sha, { ...share, pairing: async () => ({ ...pairing, server: "http://127.0.0.1:8787@other" }) }));
});

test("a verified import with no test environment precedes the first XCTest in both documents plans", async () => {
  const source = inventory(".");
  for (const mode of ["full", "live"] as const) {
    const calls: string[] = [];
    const runner = hostedRunner(facts, async () => facts, async (argv, env) => {
      calls.push(argv[1]!);
      if (argv[0] === "xcrun") {
        assert.deepEqual(argv, ["xcrun", "simctl", "addmedia", facts.udid, "ios/Alfred/Avatar/Clips/still.png"]);
        assert.deepEqual(env, {});
        assert.equal(invocation("sdk", "/tmp/app", argv, env).input, undefined);
      } else if (argv[1] === "test-without-building") {
        assert.equal(env.TEST_RUNNER_ALFRED_PAIRING, JSON.stringify(pairing));
      }
      return 0;
    });
    await reviewIOS(runner, sha, prepare);
    for (const { selector, live } of selections(source, mode, "documents")) {
      await reviewIOS(runner, sha, {
        kind: "hosted", stage: "test", selector, bundle: "result", pairing: async () => pairing,
        profile: live ? "openai" : undefined,
      });
    }
    assert.deepEqual(calls, [
      "generate", "build-for-testing", "simctl", "test-without-building", "test-without-building", "test-without-building",
    ]);
  }
});

test("a missing, failed or interrupted import stops dispatch and still closes the service", async () => {
  for (const exit of [null, 1, 124, 143]) {
    const row: TestResult = {
      selector: "AlfredUITests/ShareUITests", exit: null, serviceExit: null, mediaExit: null, elapsedMs: 0,
      done: false, pushes: [], bundle: null, locations: [],
    };
    const calls: string[] = [];
    const controller = new AbortController();
    const service: Service = {
      pairing: Promise.resolve(pairing), finished: new Promise(() => {}),
      stop: async () => {
        calls.push("stop");
        return 0;
      },
    };
    const dispatch = withFixture(service, controller.signal, async (value, active) => {
      const runner = hostedRunner(facts, async () => facts, argv => {
        calls.push(argv[0]!);
        return importMedia(row, async timeout => {
          assert.equal(timeout, 300_000);
          await assert.rejects(importMedia(row, async () => calls.push("overlap")));
          if (exit === null) throw new Error("Missing result");
          if (exit === 143) controller.abort();
          return exit;
        });
      });
      await dispatchTest(row, () => reviewIOS(runner, sha, {
        kind: "hosted", stage: "test", selector: row.selector, bundle: "result", pairing: async () => value,
      }));
      calls.push("next");
      active.throwIfAborted();
    });
    await assert.rejects(dispatch);
    await assert.rejects(importMedia(row, async () => calls.push("duplicate")));
    assert.deepEqual(calls, ["xcrun", "stop"]);
    assert.equal(row.mediaExit, exit);
    assert.equal(row.exit, null);
  }
});

function fixtureSession(): Session {
  return { phase: "post-build", queueMs: 1, generateExit: 0, buildExit: 0, buildMs: 1, tests: [], locations: [] };
}

function fixtureRow(selector: string): TestResult {
  return {
    selector, exit: null, serviceExit: null, mediaExit: null, elapsedMs: 0,
    done: false, pushes: [], bundle: null, locations: [],
  };
}

test("only notification jobs start the isolated validator once before pairing and the first XCTest", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const source = inventory(".");
  for (const mode of ["full", "live", "cold"] as const) {
    for (const shard of matrix(mode)) {
      const session = fixtureSession();
      const calls: string[] = [];
      const signal = AbortSignal.timeout(10_000);
      const runner = hostedRunner(facts, async () => {
        calls.push("verify");
        return facts;
      }, async argv => {
        calls.push(argv[1]!);
        return 0;
      });
      for (const { selector } of selections(source, mode, shard)) {
        if (selector === "AlfredTests") continue;
        const row = fixtureRow(selector);
        session.tests.push(row);
        await prepareFixture(session, runner, sha, signal, async (argv, timeout, raw) => {
          calls.push("startup");
          assert.equal(session.tests.length, 1);
          assert.equal(timeout, 90_000);
          assert.equal(raw, true);
          assert.deepEqual(argv.slice(0, 4), ["/usr/bin/python3", "-I", "-S", "-c"]);
          assert.equal(argv.length, 5);
          assert.doesNotMatch(argv[4]!, /argv|open\(|payload|ready-|sent-|pairing/i);
          const command = invocation("sdk", "/", argv, {});
          assert.equal(command.input, undefined);
          assert.deepEqual(command.argv.slice(-6), ["/", ...argv]);
          const result = await output(argv, { env: {}, cwd: "/", signal, timeout, raw });
          now += 32_000;
          return result;
        });
        assert.deepEqual(row.pushes, []);
        assert.equal(row.done, false);
        if (shard !== "notifications") continue;
        await reviewIOS(runner, sha, {
          kind: "hosted", stage: "test", selector, bundle: "result",
          pushDir: selector.includes("/PushUITests/") ? "push" : undefined,
          pairing: async () => {
            calls.push("pair");
            return pairing;
          },
        });
      }
      if (shard === "notifications") {
        assert.deepEqual(calls.slice(0, 8), ["verify", "startup", "verify", "verify", "pair", "verify", "verify", "test-without-building"]);
        assert.deepEqual(session.tests.map(row => row.validatorMs), [32_000, undefined, undefined]);
      }
      assert.equal(calls.filter(call => call === "startup").length, shard === "notifications" ? 1 : 0);
    }
  }
});

test("startup failure or a lost lease blocks dispatch and publishes only the first fixed failure", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const selector = selections(inventory("."), "full", "notifications")[0]!.selector;
  for (const failure of ["before", "after", "exit", "timeout", "cancelled", "invalid", "late"]) {
    const session = fixtureSession();
    const row = fixtureRow(selector);
    session.tests.push(row);
    const cancel = new AbortController();
    let starts = 0;
    const runner = hostedRunner(facts, async () => {
      if (failure === "before") return { ...facts, isolated: false };
      if (failure === "after" && starts) return { ...facts, udid: "changed" };
      return facts;
    }, async () => assert.fail("unexpected launch"), session);
    await assert.rejects(prepareFixture(session, runner, sha, cancel.signal, async (argv, timeout, raw) => {
      starts++;
      now += failure === "late" ? timeout : 100;
      const opts = { cwd: "/", env: {}, timeout: 2000, signal: cancel.signal, raw };
      if (failure === "exit") return output(["/bin/sh", "-c", "exit 124"], opts);
      if (failure === "timeout") return output(["/bin/sleep", "5"], { ...opts, timeout: 50 });
      if (failure === "cancelled") {
        const child = output(["/bin/sleep", "5"], opts);
        cancel.abort();
        return child;
      }
      if (failure === "invalid") argv[4] = argv[4]! + '\nprint(" ")';
      return output(argv, opts);
    }));
    assert.equal(starts, failure === "before" ? 0 : 1);
    assert.equal(row.exit, null);
    assert.deepEqual(row.pushes, []);
    assert.equal(row.done, false);
    if (failure === "before" || failure === "after") {
      assert.equal(session.reason, "session");
      assert.equal(row.validatorMs, failure === "before" ? undefined : 100);
    } else {
      assert.equal(row.validatorMs, undefined);
      assert.partialDeepStrictEqual(row.handoff, {
        phase: "startup", cause: failure === "late" ? "timeout" : failure, running: null,
      });
      if (failure === "exit" || failure === "timeout") assert.equal(row.handoff?.exit, 124);
      if (failure === "cancelled") assert.equal(row.handoff?.exit, 143);
    }
    assert.doesNotMatch(JSON.stringify(session), /sleep|python|changed|payload|ready-|sent-/);
  }
});

test("the driver sends each requested push once and rejects gaps, failed delivery and an absent completion", async t => {
  const foreground = "AlfredUITests/PushUITests/testNotificationsFollowTheForegroundRuleAndATapOpensTheChatAtItsMessage";
  const action = "AlfredUITests/PushUITests/testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground";
  const run = async (selector: string, count: number, error?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "push-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const marker = (name: string) => writeFileSync(join(dir, name), "");
    writeFileSync(join(dir, "payload.json"), "{}");
    marker(error === "gap" ? "ready-2" : "ready-1");
    const pushes: number[] = [];
    await drivePush(selector, dir, pushes, async file => {
      assert.equal(file, join(dir, "payload.json"));
      if (error === "failure") return 1;
      if (pushes.length + 1 < count) marker("ready-" + (pushes.length + 2));
      else if (!error) marker("done");
      return 0;
    }, () => error !== "exit", AbortSignal.timeout(1500), 1);
    assert.equal(pushes.length, count);
  };
  await run(foreground, 5);
  await run(action, 1);
  await run(action, 4);
  await assert.rejects(run(foreground, 4));
  await assert.rejects(run(action, 5));
  for (const error of ["failure", "exit", "gap"]) await assert.rejects(run(action, 1, error));
});

test("service exit cancels the test and cleanup runs on every exit", async () => {
  for (const scenario of ["pass", "startup", "exit", "failure", "cancel", "stop"]) {
    const controller = new AbortController();
    let stopped = 0;
    const exited = Promise.withResolvers<number>();
    const service: Service = {
      pairing: Promise.resolve(scenario === "startup" ? {} : pairing),
      finished: exited.promise,
      stop: async () => {
        stopped++;
        exited.resolve(0);
        return scenario === "stop" ? 1 : 0;
      },
    };
    const result = withFixture(service, controller.signal, async (value, signal) => {
      assert.deepEqual(value, pairing);
      if (scenario === "failure") throw new Error("test failed");
      if (scenario === "cancel") controller.abort();
      if (scenario === "exit") {
        exited.resolve(0);
        await exited.promise;
        assert.equal(signal.aborted, true);
      }
    });
    if (scenario === "pass") await result;
    else await assert.rejects(result);
    assert.equal(stopped, 1);
  }
});

test("timed out and cancelled commands are stopped and reaped", async () => {
  const child = [process.execPath, "-e", "setInterval(() => {}, 1000)"];
  const options = { env: {}, cwd: ".", timeout: 100 };
  assert.equal(await start(child, options).finished, 124);
  const controller = new AbortController();
  const task = start(child, { ...options, signal: controller.signal, timeout: 5000 });
  controller.abort();
  assert.notEqual(await task.finished, 0);
  assert.equal(task.active(), false);
});
