import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { reviewIOS, type IOSReviewRunner } from "../review-ios.ts";
import { drivePush, fixture, pushFailure, validatorStartup, withFixture } from "./driver.ts";
import { device, digest, environment, hosted, need, sessionLimitMs, status, verifyOwner, verifyPostBuild, type Slot } from "./host.ts";
import { inventory, pushes, selections, type Selection } from "./inventory.ts";
import { account, candidateCommand, cleanScratch, handOff, invocation, verifyBoundary } from "./isolation.ts";
import { receiveInput } from "./live.ts";
import { output, start } from "./process.ts";
import { bundle, diagnostics, mediaLimitMs, validatorLimitMs, type Session, type TestResult } from "./results.ts";
import { eventIdentity, hostedRunner } from "./session.ts";

export async function importMedia(row: TestResult, run: (timeout: number) => Promise<number>) {
  need(row.selector === "AlfredUITests/ShareUITests" && row.exit === null && row.mediaExit === null && row.mediaMs === undefined);
  row.mediaMs = 0;
  const before = Date.now();
  try {
    row.mediaExit = await run(mediaLimitMs);
    return row.mediaExit;
  } finally {
    row.mediaMs = Date.now() - before;
  }
}

export async function prepareFixture(
  session: Session, runner: IOSReviewRunner, head: string, signal: AbortSignal,
  execute: (argv: string[], timeout: number, raw: boolean) => Promise<string>,
) {
  signal.throwIfAborted();
  need(await runner.verify(head, "hosted"));
  signal.throwIfAborted();
  const first = session.tests.find(row => pushes.has(row.selector));
  if (!first || first !== session.tests.at(-1)) return;
  need(first.validatorMs === undefined && !first.handoff);
  session.phase = "push";
  const before = Date.now();
  try {
    const response = await execute(validatorStartup(), validatorLimitMs, true);
    signal.throwIfAborted();
    const elapsedMs = Date.now() - before;
    if (elapsedMs >= validatorLimitMs) {
      first.handoff = { phase: "startup", cause: "timeout", elapsedMs, running: null };
      throw new Error("Validator startup timed out");
    }
    need(response === "ready" && elapsedMs > 0);
    first.validatorMs = elapsedMs;
  } catch (error) {
    first.handoff ??= pushFailure("startup", before, error, signal, null);
    throw error;
  }
  need(await runner.verify(head, "hosted"));
  signal.throwIfAborted();
}

export async function dispatchTest(row: TestResult, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    if (!row.exit || (pushes.has(row.selector) && !row.done)) throw error;
  }
}

async function run(slot: Slot, session: Session, signal: AbortSignal) {
  const { app, developer, facts, root, scratch, mode, shard, sdk } = slot;
  const holder = { slot: process.env.SIMQ_SLOT, pid: process.ppid, session: facts.session, udid: facts.udid };
  const env = environment(developer);
  const source = inventory(app);
  const groups = selections(source, mode, shard);
  const build = join(app, "ios/build");
  const started = Date.now();
  let project: string | undefined;
  let buildId: number | undefined;
  let current = signal;

  async function inspect() {
    current.throwIfAborted();
    session.phase = "isolation";
    session.reason = "host";
    need(hosted(process.env));
    const boundary = await verifyBoundary(root, current, session, facts.boundary);
    session.phase = "queue";
    const timeouts = session.listTimeouts;
    await status(root, developer, current, session, holder);
    if (session.listTimeouts !== timeouts) {
      session.phase = "isolation";
      await verifyBoundary(root, current, session, boundary);
    }
    session.phase = "isolation";
    session.reason = "session";
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
    const identity = eventIdentity(process.env, event, mode);
    delete session.reason;
    session.phase = "device";
    const { udid, runtime } = await device(developer, sdk, "Booted", current, session);
    session.reason = "device";
    need(udid === facts.udid && runtime === slot.runtime);
    delete session.reason;
    session.phase = "generated";
    need(lstatSync(root).isDirectory() && lstatSync(app).isDirectory() && lstatSync(app).uid === account.uid);
    if (project) need(digest(app, "generated") === project);
    else need(!existsSync(join(app, "ios/Alfred.xcodeproj")) && digest(app, "base") === slot.prepared);
    session.phase = "derived-data";
    if (buildId) need(lstatSync(build).isDirectory() && lstatSync(build).ino === buildId);
    else need(!existsSync(build));
    session.phase = "controller";
    const controller = digest(process.cwd(), "controller");
    need(controller === facts.controller);
    session.phase = "source";
    const source = digest(app, "source");
    current.throwIfAborted();
    session.phase = "queue";
    verifyOwner(holder, session);
    return { ...identity, session: process.env.SIMQ_SESSION!, udid, source, controller, boundary,
      isolated: boundary === facts.boundary, scratch: lstatSync(app).uid === account.uid, queue: udid === facts.udid };
  }

  function launch(argv: string[], extra: Record<string, string>, timeout: number, lines: string[], onTimeout?: () => void) {
    let tail = "";
    function scan(chunk: string) {
      const text = tail + chunk;
      const index = text.lastIndexOf("\n");
      tail = text.slice(index + 1).slice(-4096);
      if (index < 0 || lines.length >= 20) return;
      for (const line of diagnostics(text.slice(0, index), source)) {
        if (lines.length < 20 && !lines.includes(line)) lines.push(line);
      }
    }
    const [tool, ...args] = argv;
    const executable = tool === "xcodegen" ? "/opt/homebrew/bin/xcodegen" : "/usr/bin/" + tool;
    const entry = invocation(developer, app, [executable, ...args], extra);
    return start(entry.argv, { env, cwd: "/", input: entry.input, signal: current, timeout, onTimeout, output: scan, error: scan });
  }

  const builder = hostedRunner(facts, inspect, async (argv, extra) => {
    if (argv[0] === "xcodegen") {
      session.phase = "generation";
      session.generateExit = await launch(argv, extra, 120_000, session.locations).finished;
      if (session.generateExit === 0) {
        session.phase = "generated";
        project = digest(app, "generated");
      }
      return session.generateExit;
    }
    session.phase = "build";
    const before = Date.now();
    session.buildExit = await launch(argv, extra, 25 * 60_000, session.locations).finished;
    session.buildMs = Date.now() - before;
    if (session.buildExit === 0) buildId = lstatSync(build).ino;
    return session.buildExit;
  }, session);
  session.queueMs = started - slot.queued;
  let key: string | undefined;
  if (groups.some(group => group.live)) {
    need(await builder.verify(facts.head, "hosted"));
    key = await receiveInput(root, facts.session, signal);
  }
  await reviewIOS(builder, facts.head, { kind: "hosted", stage: "prepare" });
  await verifyPostBuild(slot, holder, session, signal);

  function pushCommand(command: string[], timeout: number, raw = false) {
    verifyOwner(holder, session);
    const entry = invocation(developer, "/", command, {});
    return output(entry.argv, { cwd: "/", env, signal: current, timeout, raw });
  }

  async function test(group: Selection, row: TestResult, dir: string, pairing?: unknown) {
    const { selector, ids } = group;
    const path = join(dir, "result.xcresult");
    const pushDir = pushes.has(selector) ? join(dir, "push") : undefined;
    await handOff(dir, current);
    const runner: IOSReviewRunner = hostedRunner(facts, inspect, async (argv, extra) => {
      if (argv[0] === "xcrun") {
        need(session.tests.length === 1 && Object.keys(extra).length === 0);
        session.phase = "share";
        return importMedia(row, timeout => launch(argv, {}, timeout, row.locations).finished);
      }
      if (selector === "AlfredUITests/ShareUITests") {
        need(row.mediaExit === 0 && row.mediaMs && row.mediaMs <= mediaLimitMs);
      }
      need(!existsSync(path));
      if (pushDir) {
        session.phase = "push";
        const before = Date.now();
        try {
          await pushCommand(["/bin/mkdir", "-m", "755", pushDir], 5000);
        } catch (error) {
          row.handoff = pushFailure("markers", before, error, current, null);
          throw error;
        }
      }
      session.phase = "test";
      const timeout = selector === "AlfredTests" ? 20 * 60_000 : 50 * 60_000;
      const child = launch(argv, extra, timeout, row.locations);
      try {
        if (pushDir) {
          session.phase = "push";
          const send = (file: string, onTimeout: () => void) => {
            verifyOwner(holder, session);
            const command = ["xcrun", "simctl", "push", facts.udid, "com.example.alfred", file];
            return launch(command, {}, 30_000, row.locations, onTimeout).finished;
          };
          await drivePush(selector, pushDir, row.pushes, send, child.active, current, 500, {
            uid: account.uid,
            async verify() {
              const lease = await runner.verify(facts.head, "hosted");
              session.phase = "push";
              need(lease?.queued && lease.session === facts.session && lease.udid === facts.udid);
            },
            execute: command => pushCommand(command, 30_000),
            failed(failure) { row.handoff = failure; },
          });
          row.done = true;
        }
        return await child.finished;
      } finally {
        row.exit = await child.stop();
      }
    }, session);
    try {
      await dispatchTest(row, () => reviewIOS(runner, facts.head, {
        kind: "hosted", stage: "test", selector, bundle: path, pushDir, pairing: async () => pairing,
        profile: group.live ? "openai" : undefined,
      }));
    } finally {
      if (row.exit !== null && !current.aborted) {
        const previous = session.phase;
        session.phase = "bundle";
        const read = async (part: string) => {
          const argv = ["/usr/bin/xcrun", "xcresulttool", "get", "test-results", part, "--path", path];
          try {
            need(await verifyBoundary(root, current) === facts.boundary);
            return JSON.parse(await output(candidateCommand(developer, argv), { cwd: "/", env, signal: current, timeout: 90_000 }));
          } catch {
            return null;
          }
        };
        row.bundle = bundle(await read("tests"), await read("summary"), ids, facts.udid);
        session.phase = previous;
      }
    }
  }

  for (const group of groups) {
    signal.throwIfAborted();
    const before = Date.now();
    const dir = mkdtempSync(join(scratch, "test-"));
    chmodSync(dir, 0o755);
    const state = mkdtempSync(join(root, "g-"));
    const row: TestResult = {
      selector: group.selector, exit: null, serviceExit: null, mediaExit: null, elapsedMs: 0,
      done: false, pushes: [], bundle: null, locations: [],
    };
    try {
      if (session.tests.length) {
        for (const action of [["uninstall", facts.udid, "com.example.alfred"], ["keychain", facts.udid, "reset"]]) {
          need(await builder.verify(facts.head, "hosted"));
          session.phase = "reset";
          const reset = candidateCommand(developer, ["/usr/bin/xcrun", "simctl", ...action]);
          await output(reset, { cwd: "/", env, signal, timeout: 60_000 });
        }
      }
      session.tests.push(row);
      if (group.selector === "AlfredTests") {
        await test(group, row, dir);
      } else {
        await prepareFixture(session, builder, facts.head, signal, pushCommand);
        session.phase = "fixture";
        if (group.live) need(key);
        const paid = group.live && key ? { key, plan: group.live } : undefined;
        const service = fixture(state, group.seeds, signal, 55 * 60_000, paid);
        try {
          await withFixture(service, signal, async (pairing, active) => {
            current = active;
            await test(group, row, dir, pairing);
          });
          if (service.live) row.live = service.live.finish();
        } finally {
          row.serviceExit = await service.finished;
          current = signal;
        }
      }
    } finally {
      row.elapsedMs = Date.now() - before;
      rmSync(state, { recursive: true, force: true });
      if (lstatSync(dir).uid === account.uid) await cleanScratch(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  need(await builder.verify(facts.head, "hosted"));
  session.phase = "complete";
}

if (import.meta.main) {
  const session: Session = { phase: "isolation", queueMs: 0, generateExit: null, buildExit: null, buildMs: 0, locations: [], tests: [] };
  const cancel = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => cancel.abort());
  try {
    const slot: Slot = JSON.parse(process.argv[2]!);
    const remaining = slot.started + sessionLimitMs - Date.now();
    need(remaining > 0);
    await run(slot, session, AbortSignal.any([cancel.signal, AbortSignal.timeout(remaining)]));
  } catch {
    process.exitCode = 1;
  } finally {
    console.log(JSON.stringify(session));
  }
}
