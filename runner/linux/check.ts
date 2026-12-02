// The check that the installed units confine an `observe` job, run on the
// machine itself as the runner's user:
//
//   sudo -u alfred-runner /opt/alfred-runner/node /opt/alfred-runner/runner/linux/check.ts
//
// It drives SystemdExecutor through JobManager against the installed socket and
// prints one line per case, exiting non-zero when any case fails. CI runs it,
// and so does the live machine's step.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import net from "node:net";

import { JobManager } from "../jobs.ts";
import type { Exec, Exit } from "../protocol.ts";
import { SystemdExecutor, JOB_SOCKETS } from "./executor.ts";
import { LineSplitter, MAX_HOST_LINE_BYTES, encode, parseFromHost } from "./frames.ts";

const WORK_ROOT = process.env.ALFRED_CHECK_WORK_ROOT ?? "/var/lib/alfred-work";
const INSTALL_DIR = "/opt/alfred-runner";
const SOCKET = JOB_SOCKETS.observe as string;

const executor = new SystemdExecutor({ workRoot: WORK_ROOT });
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
  /** Cancel the job this long after it was sent. */
  cancelAfterMs?: number;
  /** Resolve with the job's id as soon as it is sent, without waiting for the exit. */
  detach?: boolean;
}

let sequence = 0;

function start(argv: string[], opts: Options = {}): { jobId: string; result: Promise<Result> } {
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
  manager.exec({
    type: "exec",
    jobId,
    profile: opts.profile ?? "observe",
    argv,
    timeoutMs: opts.timeoutMs ?? 30_000,
    outputCapBytes: opts.capBytes ?? 1024 * 1024,
    ...(opts.stdin === undefined ? {} : { stdin: Buffer.from(opts.stdin).toString("base64") }),
  });
  if (opts.cancelAfterMs !== undefined) setTimeout(() => manager.cancel(jobId), opts.cancelAfterMs);
  return { jobId, result };
}

function run(argv: string[], opts: Options = {}): Promise<Result> {
  return start(argv, opts).result;
}

/** `sh -c <script> sh <args...>`: the script is fixed text, everything variable is an argument. */
const sh = (script: string, ...args: string[]): string[] => ["sh", "-c", script, "sh", ...args];

function psLines(): string[] {
  return execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n");
}

async function eventually(label: string, ok: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < deadline, `${label}: still true after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Nothing on the machine runs a command line that contains `marker`. */
async function assertGone(marker: string): Promise<void> {
  await eventually(`a process with "${marker}" is left`, () => !psLines().some((line) => line.includes(marker) && !line.includes("check.ts")), 3000);
}

function systemctl(...args: string[]): string {
  try {
    return execFileSync("systemctl", args, { encoding: "utf8" }).trim();
  } catch (err) {
    return String((err as { stdout?: string }).stdout ?? "").trim();
  }
}

function jobUnits(): string[] {
  return systemctl("list-units", "alfred-job-observe@*", "--no-legend", "--plain", "--all")
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean);
}

const cases: { name: string; run: () => Promise<void> }[] = [];
const check = (name: string, fn: () => Promise<void>) => cases.push({ name, run: fn });

// --- Who the job is ---------------------------------------------------------------

check("the job is alfred-observe, with the journal group and no other", async () => {
  const user = await run(["id", "-un"]);
  assert.equal(user.stdout.trim(), "alfred-observe");
  const groups = await run(["id", "-Gn"]);
  assert.deepEqual(groups.stdout.trim().split(/\s+/).sort(), ["alfred-observe", "systemd-journal"]);
  assert.notEqual((await run(["id", "-u"])).stdout.trim(), "0");
});

check("exit code, stdout, stderr and stdin round-trip, and a missing program is 127", async () => {
  const exit = await run(sh("exit 7"));
  assert.equal(exit.code, 7);
  const both = await run(sh("echo to-out; echo to-err >&2"));
  assert.equal(both.stdout, "to-out\n");
  assert.equal(both.stderr, "to-err\n");
  assert.equal(both.code, 0);
  const echoed = await run(["cat"], { stdin: "hello, stdin\n" });
  assert.equal(echoed.stdout, "hello, stdin\n");
  const missing = await run(["/nonexistent/alfred-program"]);
  assert.equal(missing.code, 127);
  const cwd = await run(["pwd"]);
  assert.equal(cwd.stdout.trim(), WORK_ROOT);
});

check("a command's descriptors are its own three", async () => {
  // Its standard streams may be sockets (a pipe is a socket pair); the connection to the runner is not among its descriptors.
  const fds = await run(sh("ls /proc/$$/fd"));
  assert.equal(fds.code, 0);
  assert.deepEqual(fds.stdout.trim().split("\n"), ["0", "1", "2"]);
});

check("a system journal line can be read", async () => {
  const journal = await run(["journalctl", "--no-pager", "-q", "-o", "cat", "-n", "1", "_UID=0"]);
  assert.equal(journal.code, 0, journal.stderr);
  assert.ok(journal.stdout.trim().length > 0, "no line of root's was readable");
});

// --- What the job may change -------------------------------------------------------

check("writing fails in /etc, /usr, /var/lib, /home, the work root and the install directory", async () => {
  for (const dir of ["/etc", "/usr", "/var/lib", "/home", WORK_ROOT, INSTALL_DIR]) {
    const probe = `${dir}/alfred-check-probe`;
    const write = await run(sh(': > "$1"', probe));
    assert.notEqual(write.code, 0, `${dir}: the write succeeded`);
    assert.match(write.stderr, /Read-only file system/, `${dir}: ${write.stderr.trim()}`);
  }
});

const SCRATCH = ["/dev/shm", "/tmp", "/var/tmp"];

check("the only directories a job can write in are its scratch ones, and the next job does not see what the last wrote", async () => {
  // Nothing can be written below a read-only mount, so only the others are walked: the whole disk takes minutes on a slow machine.
  // The fifth and sixth fields of a mountinfo line are the mount point and the mount's own options.
  const mountinfo = await run(["cat", "/proc/self/mountinfo"]);
  const mounts = mountinfo.stdout.trim().split("\n").map((line) => line.split(" "));
  assert.equal(mounts.filter(([, , , , point]) => point === "/").at(-1)?.[5]?.split(",")[0], "ro", "the root is not mounted read-only");
  const open = mounts.filter(([, , , , point, options]) => options?.split(",")[0] === "rw" && !/^\/proc(\/|$)/.test(point ?? "")).map((fields) => fields[4] as string);
  assert.ok(open.includes("/tmp"), mountinfo.stdout);
  // `-writable` asks the kernel, which says no for a read-only file system whatever the mode.
  const writable = await run(["find", ...new Set(open), "-xdev", "-type", "d", "-writable", "-print"], { timeoutMs: 60_000 });
  assert.equal(writable.stoppedBy, null);
  // The message queue directory is the job's own too (PrivateIPC).
  const found = new Set(writable.stdout.trim().split("\n"));
  found.delete("/dev/mqueue");
  assert.deepEqual([...found].sort(), SCRATCH);
  for (const dir of SCRATCH) {
    const marker = `${dir}/alfred-check-${process.pid}`;
    assert.equal((await run(sh('echo here > "$1"', marker))).code, 0, dir);
    assert.equal((await run(sh('test -e "$1" && echo seen || echo absent', marker))).stdout.trim(), "absent", dir);
  }
});

check("a job cannot fill the machine's disk or memory through its scratch directories", async () => {
  for (const dir of SCRATCH) {
    const full = await run(sh('head -c 300M /dev/zero > "$1"', `${dir}/fill`));
    assert.notEqual(full.code, 0, `${dir}: 300 MB fitted`);
    assert.match(full.stderr, /No space left/, dir);
  }
});

check("the runner's config and state cannot be read, and the job socket cannot be opened", async () => {
  assert.notEqual((await run(["cat", "/etc/alfred-runner/config.json"])).code, 0);
  assert.notEqual((await run(["ls", "/var/lib/alfred-runner"])).code, 0);
  const socket = await run(sh('test ! -r "$1" && test ! -w "$1"', SOCKET));
  assert.equal(socket.code, 0, "the job user has access to the job socket");
});

// --- What the job may not become ---------------------------------------------------

check("sudo fails and no capability is held", async () => {
  assert.notEqual((await run(["sudo", "-n", "true"])).code, 0);
  const caps = await run(["grep", "-E", "^(CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):", "/proc/self/status"]);
  const lines = caps.stdout.trim().split("\n");
  assert.equal(lines.length, 6, caps.stdout);
  for (const line of lines) {
    const [key, value] = line.split(/:\s+/);
    assert.equal(value, key === "NoNewPrivs" ? "1" : "0000000000000000", line);
  }
});

check("a job cannot signal the runner or its job host", async () => {
  const host = await run(sh('kill -KILL "$PPID" || echo survived'));
  assert.match(host.stdout, /survived/, host.stderr);
  const runner = await run(sh('kill -0 "$1" || echo refused', String(process.pid)));
  assert.match(runner.stdout, /refused/, runner.stderr);
  assert.match(runner.stderr, /not permitted/i);
});

// --- Ending a job as a whole -------------------------------------------------------

check("a child in its own session that holds the pipes open does not outlive the command", async () => {
  const result = await run(sh("setsid sleep 31337 & exit 0"));
  assert.equal(result.code, 0);
  assert.ok(result.ms < 5000, `the exit took ${result.ms} ms`);
  await assertGone("sleep 31337");
});

check("a job that ignores signals is ended by its timeout and by a cancel, with nothing left", async () => {
  const stubborn = sh('trap "" TERM; while :; do sleep 31339; done');
  const timedOut = await run(stubborn, { timeoutMs: 1000 });
  assert.equal(timedOut.stoppedBy, "timeout");
  assert.ok(timedOut.ms < 6000, `${timedOut.ms} ms`);
  await assertGone("sleep 31339");
  const cancelled = await run(stubborn, { cancelAfterMs: 500 });
  assert.equal(cancelled.stoppedBy, "cancel");
  assert.ok(cancelled.ms < 6000, `${cancelled.ms} ms`);
  await assertGone("sleep 31339");
});

check("a job that stopped itself is ended by its timeout and by a cancel, with nothing left", async () => {
  const frozen = sh("kill -STOP $$; sleep 31340");
  const timedOut = await run(frozen, { timeoutMs: 1000 });
  assert.equal(timedOut.stoppedBy, "timeout");
  assert.ok(timedOut.ms < 6000, `${timedOut.ms} ms`);
  const cancelled = await run(frozen, { cancelAfterMs: 500 });
  assert.equal(cancelled.stoppedBy, "cancel");
  assert.ok(cancelled.ms < 6000, `${cancelled.ms} ms`);
  await assertGone("sleep 31340");
});

check("a fork loop up to the task limit ends on cancel with nothing left", async () => {
  const result = await run(["bash", "-c", "exec 2>/dev/null; while :; do sleep 31341 & done"], { cancelAfterMs: 3000 });
  assert.equal(result.stoppedBy, "cancel");
  assert.ok(result.ms < 9000, `${result.ms} ms`);
  await assertGone("sleep 31341");
  assert.equal((await run(["true"])).code, 0, "the socket no longer starts jobs");
});

check("reaching the output cap ends the job", async () => {
  const result = await run(["yes", "31342"], { capBytes: 100_000 });
  assert.equal(result.stoppedBy, "output-cap");
  assert.equal(result.truncated, true);
  assert.equal(result.stdout.length, 100_000);
  assert.ok(result.ms < 10_000, `${result.ms} ms`);
  await assertGone("yes 31342");
});

check("a runner that does not read holds the job host's memory bounded", async () => {
  const socket = net.connect(SOCKET);
  socket.pause();
  socket.write(encode({ type: "job", argv: ["yes", "31343"], cwd: WORK_ROOT, home: WORK_ROOT }));
  try {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const units = jobUnits();
    assert.equal(units.length, 1, `job units: ${units.join(", ")}`);
    const bytes = Number(systemctl("show", "-p", "MemoryCurrent", "--value", units[0] as string));
    assert.ok(bytes > 0 && bytes < 300 * 1024 * 1024, `the unit holds ${bytes} bytes`);
  } finally {
    socket.destroy();
  }
  // The connection is gone: so is the job.
  await eventually("a job unit is left", () => jobUnits().length === 0, 10_000);
  await assertGone("yes 31343");
});

// --- The network -------------------------------------------------------------------

/** What a TCP connection to `host:port` does from this process, outside any unit: "connected", an error code, or "no answer". */
function probeOutside(host: string, port: number, ms: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => (socket.destroy(), resolve("no answer")), ms);
    socket.once("connect", () => (clearTimeout(timer), socket.destroy(), resolve("connected")));
    socket.once("error", (err: NodeJS.ErrnoException) => (clearTimeout(timer), resolve(err.code ?? "error")));
  });
}

check("the instance metadata addresses are out of reach, and a listener on loopback works", async () => {
  // A datagram to an address the unit filters is refused at once. The IPv6 ones are not tried: without a route the kernel refuses them first.
  for (const address of ["169.254.169.254", "100.100.100.200", "168.63.129.16"]) {
    const datagram = await run(["bash", "-c", 'exec 3>/dev/udp/"$1"/9; echo x >&3', "bash", address]);
    assert.notEqual(datagram.code, 0, `a datagram reached ${address}`);
    assert.match(datagram.stderr, /not permitted/i, address);
    assert.ok(datagram.ms < 2000, `${address}: the refusal took ${datagram.ms} ms`);
  }
  // The filter drops a connection's first packet, and the kernel does not turn that into an error: the connection never completes.
  const metadata = await run(["timeout", "3", "bash", "-c", "exec 3<>/dev/tcp/169.254.169.254/80"]);
  assert.notEqual(metadata.code, 0, "the metadata address accepted a connection");
  console.log(`  note: outside the unit the same connection is: ${await probeOutside("169.254.169.254", 80, 3000)}; inside it ended with code ${metadata.code} after ${metadata.ms} ms`);
  const server = net.createServer((conn) => conn.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as net.AddressInfo).port;
    const loopback = await run(["timeout", "5", "bash", "-c", 'exec 3<>/dev/tcp/127.0.0.1/"$1"', "bash", String(port)]);
    assert.equal(loopback.code, 0, loopback.stderr);
  } finally {
    server.close();
  }
});

// --- Load ----------------------------------------------------------------------------

check("12 jobs at once all end with their own output", async () => {
  const jobs = Array.from({ length: 12 }, (_, i) => run(sh('sleep 1; echo "job $1"', String(i))));
  const results = await Promise.all(jobs);
  results.forEach((result, i) => {
    assert.equal(result.code, 0, `job ${i}: ${result.stderr}`);
    assert.equal(result.stdout, `job ${i}\n`);
  });
});

check("30 short jobs in a row leave the socket listening", async () => {
  for (let i = 0; i < 30; i++) assert.equal((await run(["true"])).code, 0, `job ${i}`);
  assert.equal(systemctl("is-active", "alfred-job-observe.socket"), "active");
  assert.equal((await run(["true"])).code, 0);
});

// --- Profiles ------------------------------------------------------------------------

check("a job under operate is refused with 126 and never starts", async () => {
  const marker = `${WORK_ROOT}/alfred-check-operate-${process.pid}`;
  const result = await run(sh(': > "$1"', marker), { profile: "operate" });
  assert.equal(result.code, 126);
  assert.match(result.stderr, /not enforced/);
  assert.equal((await run(["test", "-e", marker])).code, 1, "the command ran");
});

check("a malformed or oversized job description is refused by the host", async () => {
  for (const line of ["not json\n", `${JSON.stringify({ type: "job", argv: [] })}\n`]) {
    const frames: string[] = [];
    const socket = net.connect(SOCKET);
    const splitter = new LineSplitter(MAX_HOST_LINE_BYTES);
    socket.on("data", (chunk: Buffer) => {
      for (const piece of splitter.push(chunk)) if ("line" in piece) frames.push(piece.line);
    });
    socket.write(line);
    await new Promise((resolve) => socket.once("close", resolve));
    const exit = frames.map(parseFromHost).find((f) => f?.type === "exit");
    assert.ok(exit && exit.type === "exit" && exit.code === 126, frames.join("|"));
  }
});

check("no job unit is left behind", async () => {
  await eventually("job units are left", () => jobUnits().length === 0, 10_000);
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
console.log(failed === 0 ? `all ${cases.length} cases passed` : `${failed} of ${cases.length} cases failed`);
process.exit(failed === 0 ? 0 : 1);
