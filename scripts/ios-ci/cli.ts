import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  device, digest, download, environment, hosted, need, prepareWorkspace, queueEnvironment, queueRevision, snapshot,
  sessionLimitMs, status, toolchain, verifyQueue, type Slot,
} from "./host.ts";
import { inventory, liveMatrix, liveModel, matrix, selections, type Inventory, type Mode } from "./inventory.ts";
import { account, candidateCommand, cleanScratch, handOff, prepareBoundary, verifyBoundary } from "./isolation.ts";
import { serveInput, takeInput } from "./live.ts";
import { output, start } from "./process.ts";
import { aggregate, checkShard, known, queueSummary, reportSchema, sessionSchema, type Diagnostic, type Report } from "./results.ts";
import { eventIdentity, type Identity } from "./session.ts";

type Simulator = Pick<Slot, "developer" | "sdk" | "runtime"> & { udid: string };
const releaseLimitMs = 7 * 60_000;
const readinessSeconds = 13 * 60;

async function verifyIdle(
  root: string, { developer, sdk, udid, runtime }: Simulator, signal: AbortSignal, progress: Diagnostic, tools = { status, device },
) {
  await tools.status(root, developer, signal, progress);
  const stopped = await tools.device(developer, sdk, "Shutdown", signal, progress);
  progress.reason = "device";
  need(stopped.udid === udid && stopped.runtime === runtime);
  delete progress.reason;
}

function verifyReadiness(receipt: string, slot: string) {
  need(receipt.length < 2048 && receipt.endsWith("\n" + slot + "\n"));
  let stable = 0;
  let remaining = readinessSeconds;
  for (const line of receipt.split("\n").slice(0, -2)) {
    const sample = /^sample ([0-5]) (\d{1,3})$/.exec(line);
    need(sample && stable < 5);
    const count = Number(sample[1]);
    const elapsed = Number(sample[2]);
    need(elapsed <= remaining);
    remaining -= elapsed + 5;
    if (elapsed > 3) need(count === 0);
    else need(count === 1 || count === stable + 1);
    stable = count;
  }
  need(stable === 5);
}

function verifyInitialization(text: string, receipt: string, udid: string, progress: Diagnostic) {
  const label = "iPhone 18 Pro (" + udid + ")";
  const lines = text.replace(/\n$/, "").split("\n");
  progress.reason = "extra-output";
  need(text.length < 4096 && lines.length <= 5);
  progress.reason = "acquisition";
  const slot = /^simq: got slot ([12])(?: after \d+[sm])?$/.exec(lines[0]!)?.[1];
  need(slot);
  progress.reason = "boot";
  need(lines[1] === "simq: booting " + label && /^simq: booted in \d+s$/.test(lines[2] ?? ""));
  const shutdown = lines[3] ?? "";
  progress.reason = "shutdown";
  if (shutdown.startsWith("simq: could not shut down " + label + ": ")) {
    progress.reason = shutdown.includes("`xcrun simctl shutdown " + udid + "` did not finish within 2m") ?
      "shutdown-timeout" : "shutdown-failed";
  }
  need(shutdown === "simq: shut down " + label);
  progress.reason = "release";
  need(text.endsWith("\n") && /^simq: released slot ([12]) after \d+[sm]$/.exec(lines[4] ?? "")?.[1] === slot);
  progress.reason = "readiness";
  verifyReadiness(receipt, slot);
  delete progress.reason;
}

export async function initializeSimulator(
  root: string, target: Simulator, boundary: string, signal: AbortSignal,
  report: Diagnostic & Pick<Report, "started" | "phase" | "setupMs" | "initialization">,
  tools = { status, device, verifyBoundary, verifyQueue, start },
) {
  need(report.initialization === null);
  const started = Date.now();
  report.phase = "initialization";
  report.initialization = { elapsedMs: 0, exit: null, verified: false };
  const stage = report.initialization;
  try {
    signal.throwIfAborted();
    await verifyIdle(root, target, signal, report, tools);
    need(await tools.verifyBoundary(root, signal, report, boundary) === boundary);
    const file = tools.verifyQueue(root, report);
    const argv = [
      file, "run", "--device", target.udid, "--time-limit", readinessSeconds + "s", "--",
      "/bin/bash", join(import.meta.dirname, "readiness.sh"), target.udid, join(root, "bin/xcrun"),
    ];
    let text = "";
    let receipt = "";
    report.reason = "queue-job";
    try {
      stage.exit = await tools.start(argv, {
        cwd: root, env: queueEnvironment(root, target.developer), signal, timeout: (readinessSeconds + 600) * 1000, grace: 165_000,
        error(chunk) { text += chunk.slice(0, 4096 - text.length); },
        output(chunk) { receipt += chunk.slice(0, 2048 - receipt.length); },
      }).finished;
    } finally {
      await verifyIdle(root, target, AbortSignal.timeout(releaseLimitMs), report, tools);
      report.reason = "queue-job";
    }
    signal.throwIfAborted();
    if (/^simq: booted in \d+s$/m.test(text)) report.reason = "readiness";
    need(stage.exit === 0);
    verifyInitialization(text, receipt, target.udid, report);
    report.reason = "boundary";
    need(await tools.verifyBoundary(root, signal, report, boundary) === boundary);
    signal.throwIfAborted();
    delete report.reason;
    stage.verified = true;
  } finally {
    const end = Date.now();
    stage.elapsedMs = end - started;
    report.setupMs = end - report.started;
  }
}

async function execute(root: string, scratch: string, report: Report, cancel: AbortSignal, key?: string): Promise<Inventory> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(report.started + sessionLimitMs - Date.now())]);
  report.reason = "host";
  need(hosted(process.env));
  const boundary = await prepareBoundary(root, signal, report);
  const { base, head, run, attempt, mode, shard, started } = report;
  report.phase = "base";
  const trusted = await snapshot(join(root, "base"), base, signal);
  need(digest(trusted, "base") === digest(process.cwd(), "base"));
  report.phase = "source";
  const app = await snapshot(join(scratch, "candidate"), head, signal);
  const original = digest(app, "base");
  report.phase = "inventory";
  const source = inventory(app);
  const expected = selections(source, mode, shard);
  need(expected.some(item => item.live) === Boolean(key));
  report.phase = "toolchain";
  const before = Date.now();
  const target = await toolchain(signal, report).finally(() => {
    const end = Date.now();
    report.toolchainMs = end - before;
    report.setupMs = end - started;
  });
  const { developer, xcode, sdk, udid, runtime } = target;
  report.xcode = xcode;
  report.sdk = sdk;
  const env = environment(developer);
  report.phase = "queue";
  const simq = join(root, "simq");
  report.reason = "queue-integrity";
  await download(`https://raw.githubusercontent.com/nervouna/agent-workflows/${queueRevision}/skills/simq/bin/simq`, simq, signal);
  verifyQueue(root, report);
  const opts = { cwd: root, env, signal, timeout: 60_000 };
  report.phase = "xcodegen";
  if (!existsSync("/opt/homebrew/bin/xcodegen")) {
    await output(["/opt/homebrew/bin/brew", "install", "xcodegen"], {
      ...opts, timeout: 240_000, env: { ...env, HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ANALYTICS: "1" },
    });
  }
  await output(["/opt/homebrew/bin/xcodegen", "--version"], opts);
  await output(candidateCommand(developer, ["/usr/bin/defaults", "write", "com.apple.iphonesimulator", "ConnectHardwareKeyboard", "-bool", "false"]), { ...opts, cwd: "/" });
  await initializeSimulator(root, target, boundary, signal, report);
  report.phase = "source";
  const prepared = prepareWorkspace(app, original);
  report.phase = "isolation";
  await handOff(join(scratch, "candidate"), signal);
  await verifyBoundary(root, signal, report, boundary);
  report.phase = "queue";
  await status(root, developer, signal, report);
  const facts = {
    base, head, run, attempt, udid, session: randomUUID(), source: prepared.source,
    controller: digest(process.cwd(), "controller"), queue: true, boundary, isolated: !!boundary, scratch: lstatSync(app).uid === account.uid,
  };
  const slot: Slot = { root, scratch, app, prepared: prepared.base, developer, sdk, runtime, facts, mode, shard, started, queued: Date.now() };
  report.setupMs = slot.queued - started;
  const context: NodeJS.ProcessEnv = { ...queueEnvironment(root, developer), SIMQ_SESSION: facts.session };
  for (const key of [
    "GITHUB_ACTIONS", "GITHUB_REPOSITORY", "GITHUB_WORKSPACE", "GITHUB_EVENT_PATH", "GITHUB_EVENT_NAME", "GITHUB_REF",
    "GITHUB_SHA", "GITHUB_WORKFLOW_SHA", "GITHUB_WORKFLOW_REF", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT",
    "RUNNER_TEMP", "RUNNER_ENVIRONMENT", "RUNNER_OS", "RUNNER_ARCH",
  ]) context[key] = process.env[key];
  const argv = [
    verifyQueue(root, report), "run", "--device", udid, "--time-limit", "86m", "--",
    process.execPath, join(import.meta.dirname, "slot.ts"), JSON.stringify(slot),
  ];
  let text = "";
  report.reason = "queue-job";
  need(started + sessionLimitMs > Date.now());
  signal.throwIfAborted();
  const close = key ? await serveInput(root, facts.session, key, signal) : undefined;
  try {
    const command = start(argv, {
      cwd: process.cwd(), env: context, signal: cancel, timeout: started + 87 * 60_000 - Date.now(), grace: 165_000,
      output(chunk) {
        if (text.length < 1_048_576) text += chunk;
      },
    });
    report.queueExit = await command.finished;
  } finally {
    await close?.();
  }
  await finishQueue(report, text, source, () => verifyIdle(root, target, AbortSignal.timeout(releaseLimitMs), report));
  return source;
}

export async function finishQueue(report: Report, text: string, source: Inventory, cleanup: () => Promise<void>) {
  delete report.reason;
  try {
    need(text.length < 1_048_576);
    const session = sessionSchema.parse(JSON.parse(text));
    need(known(source, selections(source, report.mode, report.shard), session));
    report.session = session;
  } catch {
    report.session = null;
  }
  report.phase = "cleanup";
  await cleanup();
  if (!report.session) {
    report.phase = "report";
    report.reason = report.queueExit !== 0 && !text ? "queue-job" : "evidence";
    throw new Error("Missing or invalid session");
  }
  report.phase = report.queueExit === 0 ? "complete" : "session";
  if (report.queueExit !== 0 && report.session.phase === "complete") report.reason = "queue-job";
}

async function removeScratch(root: string, scratch: string) {
  try {
    for (const name of readdirSync(scratch)) {
      const dir = join(scratch, name);
      if (lstatSync(dir).uid === account.uid) await cleanScratch(dir);
    }
    rmSync(scratch, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function run(identity: Identity, mode: Mode, shard: string, dir: string, signal: AbortSignal, key?: string) {
  need(matrix(mode).includes(shard) && hosted(process.env));
  const temp = realpathSync(process.env.RUNNER_TEMP!);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  need(realpathSync(dir).startsWith(temp + "/") && !realpathSync(dir).startsWith(process.cwd() + "/"));
  for (const key of ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_EVENT_PATH", "GITHUB_STEP_SUMMARY"]) {
    need(realpathSync(process.env[key]!).startsWith(temp + "/"));
  }
  const root = mkdtempSync("/private/tmp/at-");
  const scratch = mkdtempSync("/private/tmp/ios-");
  chmodSync(scratch, 0o711);
  const report: Report = {
    phase: "isolation", xcode: null, sdk: null,
    ...identity, mode, shard, model: key ? liveModel : "ui-fixture", started: Date.now(), minimumFreeBytes: Number.MAX_SAFE_INTEGER,
    elapsedMs: 0, setupMs: 0, toolchainMs: 0, initialization: null, queueExit: null, session: null, cleaned: false,
  };
  function sample() {
    const { bsize, bavail } = statfsSync(root);
    report.minimumFreeBytes = Math.min(report.minimumFreeBytes, bsize * bavail);
  }
  const timer = setInterval(sample, 2000);
  let source: Inventory | undefined;
  try {
    sample();
    source = await execute(root, scratch, report, signal, key);
    signal.throwIfAborted();
  } finally {
    clearInterval(timer);
    sample();
    try {
      await removeScratch(root, scratch);
      report.cleaned = !!source && !signal.aborted;
    } catch {
      report.phase = "cleanup";
      report.reason ??= "cleanup";
      throw new Error("Cleanup failed");
    } finally {
      report.elapsedMs = Date.now() - report.started;
      const value = reportSchema.parse(report);
      console.log(queueSummary(value).join("\n"));
      console.log("Elapsed (ms)", value.elapsedMs);
      writeFileSync(join(dir, shard + ".json"), JSON.stringify(value), { flag: "wx" });
    }
  }
  need(source && checkShard(identity, source, mode, shard, report));
}

async function reconcile(identity: Identity, mode: Mode, dir: string, signal: AbortSignal) {
  const root = mkdtempSync(join(tmpdir(), "ios-ci-"));
  try {
    const app = await snapshot(join(root, "candidate"), identity.head, signal);
    digest(app, "base");
    const source = inventory(app);
    const values: unknown[] = [];
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      const stat = lstatSync(file);
      need(stat.isFile() && stat.size <= 1_048_576 && matrix(mode).includes(name.replace(/\.json$/, "")));
      const value = reportSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      need(name === value.shard + ".json");
      values.push(value);
    }
    const result = aggregate(identity, source, mode, values);
    console.log(result.lines.join("\n"));
    console.log("Wall time (ms)", result.wallMs);
    need(result.ok);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const [command, arg, input, destination] = process.argv.slice(2);
  if (command === "help") {
    console.log("node scripts/ios-ci/cli.ts matrix <full|cold|live>");
    console.log("node scripts/ios-ci/cli.ts run <full|cold|live> <shard> <report-directory>");
    console.log("node scripts/ios-ci/cli.ts aggregate <full|cold|live> <report-directory>");
    return;
  }
  const mode = z.enum(["full", "cold", "live"]).parse(arg);
  const jobs = mode === "live" ? liveMatrix(inventory(process.cwd())) : undefined;
  const key = takeInput(process.env, command === "run" && !!jobs?.find(job => job.shard === input)?.live);
  const identity = () => eventIdentity(process.env, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8")), mode);
  if (command === "matrix") {
    if (jobs) identity();
    console.log(JSON.stringify(jobs ?? matrix(mode)));
    return;
  }
  console.log("Verifying workflow identity");
  const verified = identity();
  const cancel = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => cancel.abort());
  need(input);
  if (command === "aggregate") {
    await reconcile(verified, mode, resolve(input), cancel.signal);
  } else {
    need(command === "run" && destination);
    await run(verified, mode, input, resolve(destination), cancel.signal, key);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    console.error("iOS review failed or incomplete");
    process.exitCode = 1;
  }
}
