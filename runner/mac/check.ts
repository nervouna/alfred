// The check that a Mac's container jobs are confined, run on the Mac itself by the
// owner's install step (and later by the orchestrator), never by the tests:
//
//   node runner/mac/check.ts [--image <tag>]
//
// It needs the container system service running and the job image built (the install
// script does both). `--image` checks an image built under another tag (default: the
// runner's JOB_IMAGE). It drives ContainerExecutor through JobManager against the real
// `container` program, prints one line per case and exits non-zero when any case fails.
// It uses a device id of its own, so its containers carry a prefix no installed runner
// owns: it can never remove a job of the running runner, nor the runner one of its.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { JobManager } from "../jobs.ts";
import type { Exec, Exit } from "../protocol.ts";
import { ContainerExecutor, JOB_IMAGE, MAX_JOBS, containerPrefix, defaultContainerPath } from "./executor.ts";
import { HOST_OPS } from "./host-ops.ts";

const DEVICE_ID = "alfred-mac-check";
const PREFIX = containerPrefix(DEVICE_ID);
const CONTAINER = defaultContainerPath();

const imageFlag = process.argv.indexOf("--image");
const imageTag = process.argv[imageFlag + 1];
if (process.argv.length !== (imageFlag === -1 ? 2 : 4) || (imageFlag !== -1 && (imageTag === undefined || imageTag.startsWith("--")))) {
  console.error("usage: node runner/mac/check.ts [--image <tag>]");
  process.exit(2);
}
const IMAGE = imageFlag === -1 ? JOB_IMAGE : (imageTag as string);

const probe = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-mac-check-")));
fs.writeFileSync(path.join(probe, "hello.txt"), "from the folder\n");
const FOLDER = "probe";

const executor = new ContainerExecutor({ deviceId: DEVICE_ID, folders: [{ name: FOLDER, path: probe }], image: IMAGE, log: (line) => console.error(`  executor: ${line}`) });
const outputs = new Map<string, { stdout: Buffer[]; stderr: Buffer[] }>();
const exits = new Map<string, { exit: Exit; at: number }>();
const waiters = new Map<string, () => void>();
const manager = new JobManager(
  executor,
  {
    output(jobId, stream, data) {
      outputs.get(jobId)?.[stream].push(data);
      return true;
    },
    exit(event) {
      exits.set(event.jobId, { exit: event, at: Date.now() });
      waiters.get(event.jobId)?.();
    },
  },
  (line) => console.error(`  runner: ${line}`),
);
const submit = manager.exec.bind(manager);

interface Result {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stoppedBy: Exit["stoppedBy"];
  truncated: boolean;
  /** From the call to the exit, in ms. */
  ms: number;
}

interface Options {
  profile?: Exec["profile"];
  timeoutMs?: number;
  capBytes?: number;
  stdin?: string;
  cwd?: string;
  /** Cancel the job this long after it was sent. */
  cancelAfterMs?: number;
}

let sequence = 0;

function run(argv: string[], opts: Options = {}): Promise<Result> {
  sequence += 1;
  const jobId = `check-${sequence}`;
  outputs.set(jobId, { stdout: [], stderr: [] });
  const began = Date.now();
  const result = new Promise<Result>((resolve) => {
    waiters.set(jobId, () => {
      const done = exits.get(jobId) as { exit: Exit; at: number };
      const out = outputs.get(jobId) as { stdout: Buffer[]; stderr: Buffer[] };
      resolve({
        code: done.exit.code,
        signal: done.exit.signal,
        stdout: Buffer.concat(out.stdout).toString(),
        stderr: Buffer.concat(out.stderr).toString(),
        stoppedBy: done.exit.stoppedBy,
        truncated: done.exit.truncated,
        ms: done.at - began,
      });
    });
  });
  submit({
    type: "exec",
    jobId,
    profile: opts.profile ?? "observe",
    argv,
    timeoutMs: opts.timeoutMs ?? 60_000,
    outputCapBytes: opts.capBytes ?? 1024 * 1024,
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    ...(opts.stdin === undefined ? {} : { stdin: Buffer.from(opts.stdin).toString("base64") }),
  });
  if (opts.cancelAfterMs !== undefined) setTimeout(() => manager.cancel(jobId), opts.cancelAfterMs);
  return result;
}

/** `sh -c <script> sh <args...>`: the script is fixed text, everything variable is an argument. */
const sh = (script: string, ...args: string[]): string[] => ["sh", "-c", script, "sh", ...args];

const cli = (...args: string[]): string => execFileSync(CONTAINER, args, { encoding: "utf8" });

/** The containers of this check, running or not. */
function mine(): string[] {
  return cli("list", "--all", "--quiet").split("\n").map((line) => line.trim()).filter((name) => name.startsWith(PREFIX));
}

async function eventually(label: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < deadline, `${label}: still not true after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const cases: { name: string; run: () => Promise<void> }[] = [];
const check = (name: string, fn: () => Promise<void>) => cases.push({ name, run: fn });

// --- Who the job is -----------------------------------------------------------------

check("the job is an unprivileged user and its working directory is /work", async () => {
  assert.equal((await run(["id", "-u"])).stdout.trim(), "10001");
  assert.equal((await run(["id", "-g"])).stdout.trim(), "10001");
  assert.equal((await run(["pwd"])).stdout.trim(), "/work");
  assert.equal((await run(["pwd"], { cwd: "/tmp" })).stdout.trim(), "/tmp");
  assert.equal((await run(["pwd"], { cwd: "sub" })).stdout.trim(), "/work/sub");
});

check("exit code, stdout, stderr and stdin round-trip, words that look like options arrive as they are, and a missing program is 127", async () => {
  assert.equal((await run(sh("exit 7"))).code, 7);
  const both = await run(sh("echo to-out; echo to-err >&2"));
  assert.equal(both.stdout, "to-out\n");
  assert.equal(both.stderr, "to-err\n");
  assert.equal(both.code, 0);
  assert.equal((await run(["cat"], { stdin: "hello, stdin\n" })).stdout, "hello, stdin\n");
  assert.equal((await run(["printf", "[%s]\\n", "--mount", "", "-v", "--"])).stdout, "[--mount]\n[]\n[-v]\n[--]\n");
  assert.equal((await run(["/nonexistent/alfred-program"])).code, 127);
});

// --- What the job may change and see -----------------------------------------------------

const SCRATCH = /^\/(tmp|work|dev\/shm|dev\/mqueue|dev\/pts|run|var\/tmp)(\/|$)/;

check("only /tmp, /work and their like are writable, and the next job does not see what the last wrote", async () => {
  // `-writable` asks the kernel, which says no for a read-only mount whatever the mode.
  const writable = await run(["find", "/", "-path", "/proc", "-prune", "-o", "-path", "/sys", "-prune", "-o", "-type", "d", "-writable", "-print"], { timeoutMs: 120_000 });
  assert.equal(writable.stoppedBy, null);
  const outside = writable.stdout.trim().split("\n").filter((dir) => dir !== "" && !SCRATCH.test(dir));
  assert.deepEqual(outside, [], "writable directories outside the scratch ones");
  assert.ok(writable.stdout.split("\n").includes("/tmp") && writable.stdout.split("\n").includes("/work"), writable.stdout);
  for (const dir of ["/tmp", "/work"]) {
    const marker = `${dir}/alfred-check-${process.pid}`;
    assert.equal((await run(sh('echo here > "$1"', marker))).code, 0, dir);
    assert.equal((await run(sh('test -e "$1" && echo seen || echo absent', marker))).stdout.trim(), "absent", dir);
  }
  for (const dir of ["/etc", "/usr", "/var/lib", "/mnt"]) {
    const write = await run(sh(': > "$1"', `${dir}/alfred-check-probe`));
    assert.notEqual(write.code, 0, `${dir}: the write succeeded`);
  }
});

check("a configured folder is read-only, and the Mac's home directory is not visible", async () => {
  const read = await run(["cat", `/mnt/${FOLDER}/hello.txt`]);
  assert.equal(read.stdout, "from the folder\n");
  const write = await run(sh(': > "$1"', `/mnt/${FOLDER}/alfred-check-probe`));
  assert.notEqual(write.code, 0);
  assert.match(write.stderr, /Read-only file system/);
  assert.ok(!fs.existsSync(path.join(probe, "alfred-check-probe")), "the write reached the Mac");
  const home = os.homedir();
  assert.equal((await run(sh('test ! -e "$1" && test ! -e /Users', home))).code, 0, "the Mac's home directory is visible");
  assert.equal((await run(["ls", "/mnt"])).stdout.trim(), FOLDER);
});

check("no capability is held", async () => {
  const caps = await run(["grep", "-E", "^(CapInh|CapPrm|CapEff|CapBnd|CapAmb):", "/proc/self/status"]);
  const lines = caps.stdout.trim().split("\n");
  assert.equal(lines.length, 5, caps.stdout);
  for (const line of lines) assert.equal(line.split(/:\s+/)[1], "0000000000000000", line);
});

// --- Ending a job as a whole --------------------------------------------------------------

check("a job that ignores signals is ended by its timeout and by a cancel, with no container left", async () => {
  const stubborn = sh('trap "" TERM; while :; do sleep 31339; done');
  const timedOut = await run(stubborn, { timeoutMs: 2000 });
  assert.equal(timedOut.stoppedBy, "timeout");
  assert.ok(timedOut.ms < 30_000, `${timedOut.ms} ms`);
  assert.deepEqual(mine(), []);
  const cancelled = await run(stubborn, { cancelAfterMs: 3000 });
  assert.equal(cancelled.stoppedBy, "cancel");
  assert.ok(cancelled.ms < 30_000, `${cancelled.ms} ms`);
  assert.deepEqual(mine(), []);
});

check("a cancel soon after a job is sent, while its container is still being made, leaves no container", async () => {
  for (const afterMs of [0, 100, 300, 700, 1500]) {
    const result = await run(["sleep", "60"], { cancelAfterMs: afterMs });
    assert.equal(result.stoppedBy, "cancel", `after ${afterMs} ms`);
  }
  // The next job sweeps before it starts; give the service time to settle first.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.deepEqual(mine(), []);
});

check("reaching the output cap ends the job, with no container left", async () => {
  const result = await run(["yes", "31342"], { capBytes: 100_000 });
  assert.equal(result.stoppedBy, "output-cap");
  assert.equal(result.truncated, true);
  assert.equal(result.stdout.length, 100_000);
  assert.deepEqual(mine(), []);
});

check("6 jobs run at once and a seventh is refused", async () => {
  const six = Array.from({ length: MAX_JOBS }, (_, i) => run(sh('sleep 3; echo "job $1"', String(i))));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const seventh = await run(["true"]);
  assert.equal(seventh.code, 126);
  assert.match(seventh.stderr, new RegExp(`${MAX_JOBS} jobs are running already`));
  const results = await Promise.all(six);
  results.forEach((result, i) => {
    assert.equal(result.code, 0, `job ${i}: ${result.stderr}`);
    assert.equal(result.stdout, `job ${i}\n`);
  });
  assert.equal((await run(["true"])).code, 0, "a slot is free again");
  assert.deepEqual(mine(), []);
});

check("at start a leftover container with this runner's prefix is removed and one without it is kept", async () => {
  const leftover = `${PREFIX}${"0".repeat(16)}`;
  const foreign = "alfred-mac-check-foreign";
  for (const name of [leftover, foreign]) cli("run", "--detach", "--name", name, "--progress", "none", "--entrypoint", "/bin/sleep", IMAGE, "600");
  try {
    await new ContainerExecutor({ deviceId: DEVICE_ID, image: IMAGE, log: () => {} }).prepare();
    const left = cli("list", "--all", "--quiet").split("\n").map((line) => line.trim());
    assert.ok(!left.includes(leftover), "the leftover is still there");
    assert.ok(left.includes(foreign), "a container without the prefix was removed");
  } finally {
    for (const name of [leftover, foreign]) {
      try {
        cli("delete", "--force", name);
      } catch {
        // Already gone.
      }
    }
  }
});

// --- The host's named operations ----------------------------------------------------------

check("@host lists the operations, each of them ends, and an unknown one or one with more is refused", async () => {
  const list = await run(["@host"]);
  assert.equal(list.code, 0);
  assert.deepEqual(list.stdout.trim().split("\n").map((line) => line.split(" ")[0]), [...HOST_OPS.keys()]);
  for (const name of HOST_OPS.keys()) {
    const result = await run(["@host", name], { timeoutMs: 120_000 });
    assert.equal(result.stoppedBy, null, `${name}: ${result.stoppedBy}`);
    assert.ok(result.code !== null, `${name}: no exit code`);
    console.log(`  note: @host ${name}: exit ${result.code}, ${result.stdout.length} bytes in ${result.ms} ms${result.code === 0 ? "" : `; stderr: ${result.stderr.trim().slice(0, 120)}`}`);
  }
  const unknown = await run(["@host", "no-such-operation"]);
  assert.equal(unknown.code, 126);
  assert.equal((await run(["@host", "disk", "extra"])).code, 126);
  assert.equal((await run(["@host", "disk"], { stdin: "x" })).code, 126);
  assert.equal((await run(["@host", "disk"], { cwd: "/" })).code, 126);
  assert.match((await run(["@hostile"])).stderr, /not found|No such file/i);
});

// --- Profiles ---------------------------------------------------------------------------------

check("a job under operate is refused with 126 and never starts", async () => {
  const marker = `/work/alfred-check-operate-${process.pid}`;
  const result = await run(sh(': > "$1"', marker), { profile: "operate" });
  assert.equal(result.code, 126);
  assert.match(result.stderr, /not enforced/);
});

// --- The browser program ------------------------------------------------------------------------

const LAUNCHER = "/opt/alfred-runner/bin/alfred-browse";
const PAGE_PORT = 8765;
const PAGE_REQUEST = JSON.stringify({ url: `http://127.0.0.1:${PAGE_PORT}/`, screenshot: "viewport" });

/** A job that serves one page from /tmp on loopback with the image's python3, then calls the launcher for it. */
function servedPage(): Promise<Result> {
  const script = [
    "mkdir -p /tmp/site",
    "printf '%s' '<title>alfred check</title><h1>hello from the page</h1>' > /tmp/site/index.html",
    `(cd /tmp/site && python3 -m http.server ${PAGE_PORT} --bind 127.0.0.1 > /dev/null 2>&1 &)`,
    `exec ${LAUNCHER} "$1"`,
  ].join("; ");
  return run(sh(script, PAGE_REQUEST));
}

check("the launcher with a request that is not one exits 2 with one line on stderr", async () => {
  const result = await run([LAUNCHER, "{}"]);
  assert.equal(result.code, 2, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim().split("\n").length, 1, result.stderr);
  assert.match(result.stderr, /invalid request/);
});

check("the launcher runs the browser under the job's confinement: a refused address is the result's error", async () => {
  // Port 9 is not used: the browser refuses it before connecting (ERR_UNSAFE_PORT), so it is no connection that was refused.
  const result = await run([LAUNCHER, JSON.stringify({ url: "http://127.0.0.1:8999/" })]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).error, "the connection was refused", result.stdout);
});

check("a page the job serves on loopback is read by the launcher, with its text and a picture", async () => {
  const result = await servedPage();
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.error, undefined, result.stdout);
  assert.match(body.text, /hello from the page/);
  assert.ok(typeof body.screenshot === "string" && body.screenshot.length > 0, "no picture");
});

check("the launcher waits for the network: the same call takes 1.5 s to 20 s longer than a job that runs true", async () => {
  const baseline = await run(["true"]);
  const browse = await servedPage();
  assert.equal(browse.code, 0, browse.stderr);
  console.log(`  note: the launcher's call took ${browse.ms} ms; a job that runs true took ${baseline.ms} ms`);
  assert.ok(browse.ms - baseline.ms >= 1500, `${browse.ms} ms against ${baseline.ms} ms for true`);
  assert.ok(browse.ms < 20_000, `${browse.ms} ms`);
});

check("/opt/alfred-runner is not writable by the job, and holds nothing the job's user owns or can write", async () => {
  const probe = await run(
    sh(
      'for d in "$@"; do if touch "$d/alfred-check-probe" 2> /dev/null; then echo "writable $d"; fi; done; find /opt/alfred-runner \\( ! -user 0 -o -perm /022 \\) -print',
      "/opt/alfred-runner",
      "/opt/alfred-runner/bin",
      "/opt/alfred-runner/runner",
    ),
  );
  assert.equal(probe.code, 0, probe.stderr);
  assert.equal(probe.stdout, "");
});

check("no container of this check is left behind", async () => {
  await eventually("containers are left", () => mine().length === 0);
});

let failed = 0;
for (const { name, run: body } of cases) {
  const began = Date.now();
  try {
    await body();
    console.log(`ok   ${name} (${Date.now() - began} ms)`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}: ${(err as Error).message}`);
  }
}
fs.rmSync(probe, { recursive: true, force: true });
console.log(failed === 0 ? `all ${cases.length} cases passed` : `${failed} of ${cases.length} cases failed`);
process.exit(failed === 0 ? 0 : 1);
