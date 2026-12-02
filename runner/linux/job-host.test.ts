import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";

import { cgroupDirOf, createJobCgroup } from "./cgroup.ts";
import type { JobCgroup } from "./cgroup.ts";
import { LineSplitter, MAX_HOST_LINE_BYTES, encode, parseFromHost } from "./frames.ts";
import type { FromHost, JobFrame, ToHost } from "./frames.ts";
import { closeInheritedFds, commandLine, runJobHost } from "./job-host.ts";
import type { HostDeps, HostOptions } from "./job-host.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sd-host-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let counter = 0;

const job = (over: Partial<JobFrame> = {}): JobFrame => ({ type: "job", argv: ["true"], cwd: "/work", home: "/work", ...over });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(label: string, ok: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await pause(5);
  }
}

// --- The command line ---------------------------------------------------------------

test("the command line joins the cgroup, drops to the job user with the journal group and no capability, and changes directory as that user", () => {
  const argv = commandLine(job({ argv: ["echo", "a b", "$(x)", "'q'", "--reuid=0"], cwd: "/work dir/it's" }), "/sys/fs/cgroup/u/job-1/cgroup.procs");
  assert.deepEqual(argv.slice(0, 5).map((a, i) => (i === 2 ? "<script>" : a)), ["/bin/sh", "-c", "<script>", "sh", "/sys/fs/cgroup/u/job-1/cgroup.procs"]);
  const setpriv = argv.indexOf("/usr/bin/setpriv");
  assert.equal(setpriv, 5);
  const flags = argv.slice(setpriv + 1, argv.indexOf("--", setpriv));
  assert.deepEqual(flags, ["--reuid=alfred-observe", "--regid=alfred-observe", "--groups=systemd-journal", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--no-new-privs"]);
  // The job's own words come last, after the fixed scripts, and untouched.
  assert.deepEqual(argv.slice(-7), ["sh", "/work dir/it's", "echo", "a b", "$(x)", "'q'", "--reuid=0"]);
  // The two scripts are fixed text: nothing of the job is in them.
  const scripts = argv.filter((_, i) => argv[i - 1] === "-c");
  assert.equal(scripts.length, 2);
  for (const script of scripts) assert.ok(!/work dir|\$\(x\)|q'|a b/.test(script), script);
});

// --- A host over a real socket, a fake command and a fake cgroup -----------------------

class FakeChild extends EventEmitter {
  pid = 4242;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdinSeen: Buffer[] = [];
  constructor() {
    super();
    this.stdin.on("data", (d: Buffer) => this.stdinSeen.push(d));
  }
  /** The leader exits and its pipes close, as when the whole job is gone. */
  finish(code: number | null, signal: string | null = null): void {
    this.emit("exit", code, signal);
    this.stdout.end();
    this.stderr.end();
  }
}

class FakeCgroup implements JobCgroup {
  readonly procsFile = "/fake/cgroup.procs";
  /** The kills it takes before the cgroup is empty. */
  killsToEmpty = 1;
  kills = 0;
  onKill: () => void = () => {};
  private readonly log: string[];
  constructor(log: string[]) {
    this.log = log;
  }
  signal(signal: NodeJS.Signals): void {
    this.log.push(`signal ${signal}`);
  }
  kill(): void {
    this.kills += 1;
    if (this.kills === 1) this.log.push("kill");
    this.onKill();
  }
  isEmpty(): boolean {
    return this.kills >= this.killsToEmpty;
  }
  remove(): void {
    this.log.push("remove");
  }
}

interface Rig {
  log: string[];
  frames: FromHost[];
  child: FakeChild;
  cgroup: FakeCgroup;
  spawned: { argv: string[]; env: Record<string, string>; stdin: boolean }[];
  client: net.Socket;
  /** The host is done and the client has seen everything it wrote. */
  done: Promise<void>;
  /** Client writes. */
  send(...frames: ToHost[]): void;
}

async function rig(over: { deps?: Partial<HostDeps>; opts?: HostOptions; killsToEmpty?: number } = {}): Promise<Rig> {
  const log: string[] = [];
  const child = new FakeChild();
  const cgroup = new FakeCgroup(log);
  if (over.killsToEmpty !== undefined) cgroup.killsToEmpty = over.killsToEmpty;
  const spawned: Rig["spawned"] = [];
  const deps: HostDeps = {
    openCgroup: () => cgroup,
    spawn: (argv, env, stdin) => {
      spawned.push({ argv, env, stdin });
      log.push("spawn");
      return child as unknown as ChildProcess;
    },
    ...over.deps,
  };
  const socketPath = path.join(root, `h-${(counter += 1)}.sock`);
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const accepted = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
  const client = net.connect(socketPath);
  const conn = await accepted;
  const frames: FromHost[] = [];
  const splitter = new LineSplitter(MAX_HOST_LINE_BYTES);
  client.on("error", () => {});
  client.on("data", (chunk: Buffer) => {
    for (const piece of splitter.push(chunk)) {
      const frame = "line" in piece ? parseFromHost(piece.line) : undefined;
      assert.ok(frame, "the host sent something that is not a frame");
      frames.push(frame);
      if (frame.type === "exit") log.push("frame exit");
    }
  });
  const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
  const done = runJobHost(conn, deps, { killGraceMs: 40, pollMs: 2, emptyWaitMs: 300, jobWaitMs: 5000, log: () => {}, ...over.opts })
    .then(() => closed)
    .then(() => void server.close());
  return { log, frames, child, cgroup, spawned, client, done, send: (...f) => f.forEach((x) => client.write(encode(x))) };
}

test("a job runs: output is relayed, and the exit is reported only after the cgroup was killed, found empty and removed", async () => {
  const r = await rig({ killsToEmpty: 4 });
  r.send(job({ argv: ["echo", "hi"], stdin: Buffer.from("in") }));
  await until("the command", () => r.spawned.length === 1);
  assert.deepEqual(r.spawned[0]?.env, { PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/work", LANG: "C.UTF-8" });
  assert.equal(r.spawned[0]?.stdin, true);
  assert.equal(r.spawned[0]?.argv.at(-2), "echo");
  r.child.stdout.write("hello ");
  r.child.stderr.write("oops");
  await until("the output", () => r.frames.filter((f) => f.type === "out").length === 2);
  assert.equal(Buffer.concat(r.child.stdinSeen).toString(), "in");
  r.child.finish(5);
  await r.done;
  assert.deepEqual(r.frames.map((f) => f.type), ["started", "out", "out", "exit"]);
  assert.deepEqual(r.frames.at(-1), { type: "exit", code: 5, signal: null });
  // The order that matters: kill, empty, remove, and only then the report.
  assert.deepEqual(r.log, ["spawn", "kill", "remove", "frame exit"]);
  assert.ok(r.cgroup.kills >= 4, "the cgroup is killed again until it is empty");
});

test("the exit is held while the cgroup is not empty", async () => {
  const r = await rig({ killsToEmpty: Infinity, opts: { emptyWaitMs: 80 } });
  r.send(job());
  await until("the command", () => r.spawned.length === 1);
  r.child.finish(0);
  await pause(40);
  assert.ok(!r.frames.some((f) => f.type === "exit"), "reported while something was left");
  await r.done;
  // It never empties: no report, no success, and the connection is cut so the runner sees the end without an exit.
  assert.ok(!r.frames.some((f) => f.type === "exit"));
  assert.ok(!r.log.includes("remove"));
});

test("a stop sends SIGTERM to the cgroup and, after the grace, kills it whole; a stop in the same chunk as the job counts", async () => {
  const r = await rig();
  r.cgroup.killsToEmpty = Infinity;
  r.cgroup.onKill = () => {
    r.cgroup.killsToEmpty = 0;
    r.child.finish(null, "SIGKILL");
  };
  // One write holds the job and the stop.
  r.client.write(Buffer.concat([encode(job()), encode({ type: "stop" }), encode({ type: "stop" })]));
  await r.done;
  assert.deepEqual(r.log, ["spawn", "signal SIGTERM", "kill", "remove", "frame exit"]);
  assert.deepEqual(r.frames.at(-1), { type: "exit", code: null, signal: "SIGKILL" });
});

test("a command that ends by itself while a stop is pending is reported once", async () => {
  const r = await rig();
  r.send(job());
  await until("the command", () => r.spawned.length === 1);
  r.send({ type: "stop" });
  await until("the term", () => r.log.includes("signal SIGTERM"));
  r.child.finish(null, "SIGTERM");
  await r.done;
  assert.deepEqual(r.frames.filter((f) => f.type === "exit"), [{ type: "exit", code: null, signal: "SIGTERM" }]);
});

test("when the connection is lost, the job's cgroup is killed, waited for and removed, and no exit is written", async () => {
  const r = await rig();
  r.send(job());
  await until("the command", () => r.spawned.length === 1);
  r.client.destroy();
  await r.done;
  assert.deepEqual(r.log, ["spawn", "kill", "remove"]);
});

test("a job that does not parse is refused with 126 and nothing is created", async () => {
  for (const line of ["not json\n", `${JSON.stringify({ type: "job", argv: [] })}\n`, `${JSON.stringify({ type: "stop" })}\n`]) {
    const r = await rig();
    r.client.write(line);
    await r.done;
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(r.frames.map((f) => f.type), ["out", "exit"]);
    assert.deepEqual(r.frames.at(-1), { type: "exit", code: 126, signal: null });
  }
});

test("a line over the bound is refused, not buffered", async () => {
  const r = await rig();
  const big = Buffer.alloc(17 * 1024 * 1024, 0x61);
  r.client.write(big);
  r.client.write("\n");
  await r.done;
  assert.equal(r.spawned.length, 0);
  assert.deepEqual(r.frames.at(-1), { type: "exit", code: 126, signal: null });
});

test("a cgroup that cannot be created, a command that cannot be spawned and a program that starts with a dash are refused", async () => {
  const noCgroup = await rig({ deps: { openCgroup: () => { throw Object.assign(new Error("x"), { code: "EACCES" }); } } });
  noCgroup.send(job());
  await noCgroup.done;
  assert.equal(noCgroup.spawned.length, 0);
  assert.deepEqual(noCgroup.frames.at(-1), { type: "exit", code: 126, signal: null });

  const noSpawn = await rig({ deps: { spawn: () => { throw Object.assign(new Error("x"), { code: "E2BIG" }); } } });
  noSpawn.send(job());
  await noSpawn.done;
  assert.deepEqual(noSpawn.frames.at(-1), { type: "exit", code: 126, signal: null });
  assert.ok(noSpawn.log.includes("remove"), "the cgroup of a job that did not start is removed");

  const dash = await rig();
  dash.send(job({ argv: ["-c", "true"] }));
  await dash.done;
  assert.equal(dash.spawned.length, 0);
  assert.deepEqual(dash.frames.at(-1), { type: "exit", code: 127, signal: null });
});

test("a connection that sends no job is dropped after the wait", async () => {
  const r = await rig({ opts: { jobWaitMs: 30 } });
  await r.done;
  assert.equal(r.spawned.length, 0);
});

test("a second job or any other frame after the job ends it", async () => {
  const r = await rig();
  r.send(job());
  await until("the command", () => r.spawned.length === 1);
  r.send(job());
  await r.done;
  assert.ok(r.log.includes("kill") && r.log.includes("remove"));
  assert.ok(!r.frames.some((f) => f.type === "exit"));
});

test("a runner that reads slowly pauses the command's pipes, and every byte still arrives in order", async () => {
  const r = await rig();
  r.send(job());
  await until("the command", () => r.spawned.length === 1);
  r.client.pause();
  const chunk = Buffer.alloc(64 * 1024, 0x78);
  for (let i = 0; i < 400 && !r.child.stdout.isPaused(); i++) {
    r.child.stdout.write(chunk);
    await pause(1);
  }
  assert.ok(r.child.stdout.isPaused(), "the host kept reading although the runner did not");
  assert.ok(r.child.stderr.isPaused());
  r.client.resume();
  await until("the pipes to run again", () => !r.child.stdout.isPaused());
  r.child.finish(0);
  await r.done;
  const bytes = r.frames.filter((f): f is Extract<FromHost, { type: "out" }> => f.type === "out").reduce((n, f) => n + f.data.length, 0);
  assert.ok(bytes > 0 && bytes % chunk.length === 0);
  assert.deepEqual(r.frames.at(-1), { type: "exit", code: 0, signal: null });
});

// --- Descriptors ---------------------------------------------------------------------

test("the connection's descriptor above 2 is closed and nothing else is", () => {
  const closed: number[] = [];
  const result = closeInheritedFds({
    listFds: () => ["0", "1", "2", "3", "4", "5", "x"],
    isConnection: (fd) => fd === 3 || fd === 0,
    close: (fd) => closed.push(fd),
  });
  assert.deepEqual(result, [3]);
  assert.deepEqual(closed, [3]);
});

// --- The cgroup, against a directory standing in for the cgroup file system ----------------

test("the cgroup of a process is read from its cgroup v2 line, and nothing outside the root is accepted", () => {
  assert.equal(cgroupDirOf("0::/system.slice/alfred-job-observe@1.service\n", "/sys/fs/cgroup"), "/sys/fs/cgroup/system.slice/alfred-job-observe@1.service");
  assert.throws(() => cgroupDirOf("1:name=systemd:/x\n"));
  assert.throws(() => cgroupDirOf("0::/../../etc\n", "/sys/fs/cgroup"));
});

test("a job cgroup is a directory below its parent; kill, signal, emptiness and removal are file operations", async () => {
  const parent = fs.mkdtempSync(path.join(root, "cg-"));
  const cg = createJobCgroup(parent);
  assert.equal(path.dirname(cg.procsFile), path.join(parent, fs.readdirSync(parent)[0] as string));
  const dir = path.dirname(cg.procsFile);
  // No cgroup.events file: the stand-in has none, so emptiness reads as "not known yet".
  assert.equal(cg.isEmpty(), false);
  fs.writeFileSync(path.join(dir, "cgroup.events"), "populated 1\nfrozen 0\n");
  assert.equal(cg.isEmpty(), false);
  fs.writeFileSync(path.join(dir, "cgroup.events"), "populated 0\nfrozen 0\n");
  assert.equal(cg.isEmpty(), true);
  cg.kill();
  assert.equal(fs.readFileSync(path.join(dir, "cgroup.kill"), "utf8"), "1");
  const { spawn } = await import("node:child_process");
  const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
  const exited = new Promise((resolve) => sleeper.once("exit", (_code, signal) => resolve(signal)));
  fs.writeFileSync(cg.procsFile, `${sleeper.pid}\n999999999\n`);
  cg.signal("SIGTERM");
  assert.equal(await exited, "SIGTERM");
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  cg.remove();
  assert.equal(fs.existsSync(dir), false);
  assert.equal(cg.isEmpty(), true, "a cgroup that is gone is empty");
});
