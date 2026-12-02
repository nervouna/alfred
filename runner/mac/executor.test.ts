// The Mac executor against a fake `container` program: a node script that keeps its
// containers as files in a state directory and logs every call, so a test reads what the
// executor asked for and in which order. Nothing here needs a Mac or the real program.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { JobCallbacks, JobSpec } from "../executor.ts";
import { JobManager } from "../jobs.ts";
import type { Exit } from "../protocol.ts";
import { ContainerExecutor, JOB_IMAGE, JOB_LAUNCHER, JOB_USER, MAX_JOBS, containerPrefix, runArgs } from "./executor.ts";
import type { ContainerExecutorOptions } from "./executor.ts";
import { HostOps } from "./host-ops.ts";

// --- The fake -----------------------------------------------------------------------------------------

/**
 * Commands: `system status`, `image inspect`, `list --all --quiet`, `stop`, `kill`, `delete`, `run`.
 * A job's first word picks what the container does: `echo`, `exit N`, `cat`, `pwd`, `hold` (until stopped, killed or deleted),
 * `hold-ignore-stop` (a stop does nothing), `hold-slow` (a stop takes 300 ms to show), `hold-stuck` (nothing removes it) and
 * `orphan` (the client ends at once and leaves the container; a stop only marks it). A client killed by a signal leaves its
 * container, as the real one does. State files: `service-off`, `image-missing`, `list-fails`.
 */
function fakeSource(state: string): string {
  return `
import fs from "node:fs";
import path from "node:path";
const STATE = ${JSON.stringify(state)};
const dir = path.join(STATE, "containers");
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(path.join(STATE, "calls.log"), JSON.stringify(entry) + "\\n");
const flag = (name) => fs.existsSync(path.join(STATE, name));
const read = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { return undefined; } };
// Replaced as a whole, so a list never sees half a file.
const write = (name, value) => {
  const staged = path.join(STATE, "staged-" + process.pid);
  fs.writeFileSync(staged, JSON.stringify(value));
  fs.renameSync(staged, path.join(dir, name));
};
const remove = (name) => fs.rmSync(path.join(dir, name), { force: true });
function visible(name) {
  const c = read(name);
  if (!c) return false;
  if (c.goneAt && Date.now() >= c.goneAt) { remove(name); return false; }
  return true;
}
const names = () => fs.readdirSync(dir).filter(visible);
const [command, ...rest] = args;
if (command !== "run") log(args);
const target = rest[rest.length - 1];
function end(code) { process.exit(code); }

if (command === "system") {
  if (flag("service-off")) { console.error("apiserver is not running"); end(1); }
  end(0);
} else if (command === "image") {
  end(flag("image-missing") ? 1 : 0);
} else if (command === "list") {
  if (flag("list-fails")) end(1);
  const listed = names();
  log({ listed });
  console.log(listed.join("\\n"));
  end(0);
} else if (command === "stop" || command === "kill" || command === "delete") {
  const c = read(target);
  if (c) {
    const b = c.behavior;
    if (command === "stop") {
      if (b === "hold") remove(target);
      else if (b === "hold-slow") write(target, { ...c, goneAt: Date.now() + 300 });
      else if (b === "orphan") write(target, { ...c, stopped: true });
    } else if (command === "kill") {
      if (b === "hold" || b === "hold-ignore-stop") remove(target);
    } else if (b !== "hold-stuck" && b !== "hold-slow") remove(target);
  }
  end(0);
} else if (command === "run") {
  log(args);
  const withValue = new Set(["--name", "--progress", "--user", "--cap-drop", "--memory", "--cpus", "--workdir", "--env", "--mount", "--entrypoint", "--tmpfs"]);
  const flags = new Set(["--rm", "-i", "--read-only", "--init"]);
  let i = 0;
  const opts = { mounts: [], envs: [] };
  for (; i < args.length - 1; ) {
    const a = args[++i];
    if (flags.has(a)) { if (a === "-i") opts.stdin = true; continue; }
    if (withValue.has(a)) {
      const v = args[++i];
      if (a === "--name") opts.name = v;
      if (a === "--workdir") opts.workdir = v;
      continue;
    }
    if (a.startsWith("-")) { console.error("fake container: unknown option " + a); end(64); }
    break;
  }
  const image = args[i];
  const words = args.slice(i + 1);
  if (words.some((w) => !w.startsWith("j"))) { console.error("fake container: a word without its letter"); end(65); }
  const decoded = words.map((w) => w.slice(1));
  const [program, ...more] = decoded;
  const hold = (behavior) => {
    write(opts.name, { behavior });
    setInterval(() => { if (!visible(opts.name)) end(143); }, 10);
  };
  const finishNormally = (code) => { remove(opts.name); end(code); };
  // The container exists with its behaviour from its first moment: a test may stop it as soon as it is there.
  write(opts.name, { behavior: /^(hold|orphan)/.test(program ?? "") ? program : "plain" });
  if (program === "echo") { process.stdout.write(more.join(" ") + "\\n"); finishNormally(0); }
  else if (program === "exit") finishNormally(Number(more[0]));
  else if (program === "pwd") { process.stdout.write(opts.workdir + "\\n"); finishNormally(0); }
  else if (program === "cat") {
    const chunks = [];
    if (!opts.stdin) { finishNormally(0); }
    else { process.stdin.on("data", (d) => chunks.push(d)); process.stdin.on("end", () => { process.stdout.write(Buffer.concat(chunks)); finishNormally(0); }); }
  }
  else if (program === "err") { process.stderr.write("to stderr\\n"); finishNormally(3); }
  else if (program === "orphan") { write(opts.name, { behavior: "orphan" }); end(1); }
  else if (program === "hold" || program === "hold-ignore-stop" || program === "hold-slow" || program === "hold-stuck") hold(program);
  else finishNormally(127);
} else end(2);
`;
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mac-exec-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;

interface Rig {
  state: string;
  containerPath: string;
  executor: ContainerExecutor;
  calls(): unknown[][];
  /** What each `list` answered, in order. */
  lists(): string[][];
  /** Every call that is not a `run`, as `stop name`. */
  commands(): string[];
  /** The container names that exist now. */
  containers(): string[];
  flag(name: string, on?: boolean): void;
  seed(name: string, behavior: string): void;
}

function rig(over: Partial<ContainerExecutorOptions> = {}): Rig {
  const state = path.join(root, `state-${(counter += 1)}`);
  fs.mkdirSync(path.join(state, "containers"), { recursive: true });
  const script = path.join(state, "fake.mjs");
  fs.writeFileSync(script, fakeSource(state));
  const containerPath = path.join(state, "container");
  fs.writeFileSync(containerPath, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const executor = new ContainerExecutor({
    deviceId: "dev-1",
    containerPath,
    env: { PATH: "/usr/bin:/bin" },
    hostOps: new HostOps({ table: new Map() }),
    clientWaitMs: 500,
    removeBoundMs: 4000,
    pollMs: 10,
    ...over,
  });
  const entries = (): unknown[] => {
    try {
      return fs.readFileSync(path.join(state, "calls.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const calls = (): unknown[][] => entries().filter((entry): entry is unknown[] => Array.isArray(entry));
  return {
    state,
    containerPath,
    executor,
    calls,
    lists: () => entries().flatMap((entry) => (Array.isArray(entry) ? [] : [(entry as { listed: string[] }).listed])),
    commands: () =>
      calls()
        .filter((call) => Array.isArray(call) && ["stop", "kill", "delete"].includes(call[0] as string))
        .map((call) => `${call[0]} ${call.at(-1)}`),
    containers: () => fs.readdirSync(path.join(state, "containers")),
    flag: (name, on = true) => (on ? fs.writeFileSync(path.join(state, name), "") : fs.rmSync(path.join(state, name), { force: true })),
    seed: (name, behavior) => fs.writeFileSync(path.join(state, "containers", name), JSON.stringify({ behavior })),
  };
}

interface Collected {
  out: string[];
  err: string[];
  exits: { code: number | null; signal: string | null }[];
  /** What the lists had answered when the exit was reported. */
  listsAtExit?: string[][];
  done: Promise<{ code: number | null; signal: string | null }>;
  callbacks: JobCallbacks;
}

function collect(r?: Rig): Collected {
  const c = {} as Collected;
  c.out = [];
  c.err = [];
  c.exits = [];
  c.done = new Promise((resolve) => {
    c.callbacks = {
      output: (stream, data) => (stream === "stdout" ? c.out : c.err).push(data.toString()),
      exit: (result) => {
        c.listsAtExit = r?.lists();
        c.exits.push(result);
        resolve(result);
      },
    };
  });
  return c;
}

const observe = (argv: string[], more: Partial<JobSpec> = {}): JobSpec => ({ profile: "observe", argv, ...more });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(label: string, ok: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < deadline, `${label}: still not true after ${ms} ms`);
    await pause(10);
  }
}

/** The names of a rig's containers that the executor started (its prefix). */
const own = (r: Rig) => r.containers().filter((name) => name.startsWith(containerPrefix("dev-1")));

// --- The command line -------------------------------------------------------------------------------

test("a job is one container run with a fixed command line, whatever the job's words are", async () => {
  const r = rig({ folders: [{ name: "docs", path: "/data/my docs" }, { name: "src", path: "/data/src" }] });
  const c = collect(r);
  r.executor.start(observe(["--mount", "x"]), c.callbacks);
  await c.done;
  const run = r.calls().find((call) => call[0] === "run") as string[];
  const name = run[run.indexOf("--name") + 1] as string;
  assert.match(name, new RegExp(`^${containerPrefix("dev-1")}[0-9a-f]{16}$`));
  // The line of a job with argv ["--mount", "x"]:
  assert.deepEqual(run, [
    "run", "--rm", "--name", name, "--progress", "none",
    "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/work",
    "--user", "10001:10001", "--cap-drop", "ALL", "--init", "--memory", "1G", "--cpus", "2",
    "--workdir", "/work",
    "--env", "HOME=/work", "--env", "LANG=C.UTF-8",
    "--mount", "type=bind,source=/data/my docs,target=/mnt/docs,readonly",
    "--mount", "type=bind,source=/data/src,target=/mnt/src,readonly",
    "--entrypoint", "/usr/local/bin/alfred-job",
    "alfred-runner-job:1", "j--mount", "jx",
  ]);
  assert.equal(JOB_IMAGE, "alfred-runner-job:1");
  assert.equal(JOB_LAUNCHER, "/usr/local/bin/alfred-job");
  assert.equal(JOB_USER, "10001:10001");
  // Nothing that opens the VM to the Mac: no port, socket, agent, host variable or mount of a job's choosing.
  for (const flagged of ["--publish", "-p", "--publish-socket", "--ssh", "--volume", "-v", "--network", "--virtualization", "--cap-add", "--env-file", "--kernel"]) assert.ok(!run.includes(flagged), flagged);
  assert.deepEqual(run.filter((word, i) => run[i - 1] === "--env"), ["HOME=/work", "LANG=C.UTF-8"]);
});

test("words that look like options stay after the image, each with its letter, and the container receives them as they were", async () => {
  const r = rig();
  const base = runArgs({ name: "n", spec: observe(["a"]), folders: [] });
  const imageAt = base.indexOf(JOB_IMAGE);
  const hostile = [["--mount", "x"], ["-v", "/:/host"], ["--"], [""], ["-x"], ["--help"], ["--entrypoint", "sh"], ["-"], ["--name=evil"], ["--rm"], ["j"], [" --mount"]];
  for (const words of hostile) {
    const line = runArgs({ name: "n", spec: observe(words), folders: [] });
    assert.deepEqual(line.slice(0, imageAt), base.slice(0, imageAt), JSON.stringify(words));
    assert.deepEqual(line.slice(imageAt), [JOB_IMAGE, ...words.map((word) => `j${word}`)]);
  }
  // Through the fake, which refuses any option it does not know and any word without its letter.
  const c = collect(r);
  r.executor.start(observe(["echo", "--mount", "x", "", "-v", "--"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 0, signal: null });
  assert.equal(c.out.join(""), "--mount x  -v --\n");
});

test("the launcher takes the letter off every word and runs the words", () => {
  const launcher = fileURLToPath(new URL("./alfred-job", import.meta.url));
  const run = (...words: string[]) => spawnSync("sh", [launcher, ...words], { encoding: "utf8" });
  const echoed = run("jprintf", "j[%s]\\n", "j--mount", "j", "j-v", "j--", "ja b");
  assert.equal(echoed.stdout, "[--mount]\n[]\n[-v]\n[--]\n[a b]\n");
  assert.equal(echoed.status, 0);
  assert.equal(run("jsh", "j-c", "jexit 7").status, 7);
  assert.equal(run().status, 126);
});

test("the working directory is /work, or the job's cwd resolved against it", () => {
  const dir = (cwd?: string) => {
    const line = runArgs({ name: "n", spec: observe(["x"], cwd === undefined ? {} : { cwd }), folders: [] });
    return line[line.indexOf("--workdir") + 1];
  };
  assert.equal(dir(), "/work");
  assert.equal(dir("sub/dir"), "/work/sub/dir");
  assert.equal(dir("/etc"), "/etc");
  assert.equal(dir("../tmp"), "/tmp");
  assert.equal(dir("-x"), "/work/-x");
});

test("stdin is given with -i only when the job has one, and reaches the process", async () => {
  const r = rig();
  const without = collect(r);
  r.executor.start(observe(["cat"]), without.callbacks);
  await without.done;
  const withInput = collect(r);
  r.executor.start(observe(["cat"], { stdin: Buffer.from("hello, stdin\n") }), withInput.callbacks);
  assert.deepEqual(await withInput.done, { code: 0, signal: null });
  assert.equal(withInput.out.join(""), "hello, stdin\n");
  const runs = r.calls().filter((call) => call[0] === "run");
  assert.equal(runs.length, 2);
  assert.ok(!(runs[0] as string[]).includes("-i"));
  assert.ok((runs[1] as string[]).includes("-i"));
});

test("a job's exit code and output come back, and each container has its own name", async () => {
  const r = rig();
  const a = collect(r);
  const b = collect(r);
  r.executor.start(observe(["err"]), a.callbacks);
  r.executor.start(observe(["exit", "7"]), b.callbacks);
  assert.deepEqual(await a.done, { code: 3, signal: null });
  assert.deepEqual(await b.done, { code: 7, signal: null });
  assert.equal(a.err.join(""), "to stderr\n");
  const names = r.calls().filter((call) => call[0] === "run").map((call) => (call as string[])[(call as string[]).indexOf("--name") + 1]);
  assert.equal(new Set(names).size, 2);
  assert.deepEqual(r.containers(), []);
});

test("containerPrefix is a fixed-length digest of the device id, so no prefix starts another", () => {
  assert.match(containerPrefix("x7k2p9"), /^alfred-[0-9a-f]{12}-$/);
  assert.notEqual(containerPrefix("a"), containerPrefix("a-b"));
  assert.ok(!containerPrefix("a-b").startsWith(containerPrefix("a")));
  assert.equal(containerPrefix("a"), containerPrefix("a"));
});

// --- Refusals -------------------------------------------------------------------------------------------

test("with the service off or the image missing a job is refused with 126 and one line saying which, and nothing is started, pulled or built", async () => {
  const r = rig();
  r.flag("service-off");
  const off = collect(r);
  r.executor.start(observe(["echo", "x"]), off.callbacks);
  assert.deepEqual(await off.done, { code: 126, signal: null });
  assert.match(off.err.join(""), /^runner: not started: the container system service is not running \(the owner starts it with: container system start\)\n$/);
  r.flag("service-off", false);
  r.flag("image-missing");
  const missing = collect(r);
  r.executor.start(observe(["echo", "x"]), missing.callbacks);
  assert.deepEqual(await missing.done, { code: 126, signal: null });
  assert.match(missing.err.join(""), /^runner: not started: the job image alfred-runner-job:1 is missing \(the owner builds it by running the install script again\)\n$/);
  r.flag("image-missing", false);
  const fine = collect(r);
  r.executor.start(observe(["echo", "x"]), fine.callbacks);
  assert.deepEqual(await fine.done, { code: 0, signal: null });
  // The only subcommands the runner ever uses.
  const used = new Set(r.calls().map((call) => `${call[0]}${call[0] === "system" || call[0] === "image" ? ` ${call[1]}` : ""}`));
  for (const word of used) assert.ok(["system status", "image inspect", "list", "run", "stop", "kill", "delete"].includes(word), word);
  assert.equal(r.calls().filter((call) => call[0] === "run").length, 1, "only the job that could run was started");
});

test("a container program that cannot run, a job under operate and a job without a program are refused with 126", async () => {
  const gone = rig({ containerPath: path.join(root, "no-such-container") });
  const none = collect();
  gone.executor.start(observe(["echo"]), none.callbacks);
  // The service check cannot run: the job is refused as if the service were off.
  assert.deepEqual(await none.done, { code: 126, signal: null });
  assert.match(none.err.join(""), /not started/);
  const r = rig();
  const op = collect();
  r.executor.start({ profile: "operate", argv: ["echo"] }, op.callbacks);
  assert.deepEqual(await op.done, { code: 126, signal: null });
  assert.match(op.err.join(""), /observe jobs only/);
  assert.deepEqual(r.executor.enforces, ["observe"]);
  const empty = collect();
  r.executor.start(observe([]), empty.callbacks);
  assert.deepEqual(await empty.done, { code: 126, signal: null });
  assert.match(empty.err.join(""), /no program/);
});

test("at most 6 jobs run at once; a seventh is refused with 126 and a line, and a slot frees when an exit is reported", async () => {
  const r = rig();
  const jobs = Array.from({ length: MAX_JOBS }, () => {
    const c = collect(r);
    return { c, running: r.executor.start(observe(["hold"]), c.callbacks) };
  });
  const seventh = collect(r);
  r.executor.start(observe(["hold"]), seventh.callbacks);
  assert.deepEqual(await seventh.done, { code: 126, signal: null });
  assert.match(seventh.err.join(""), /6 jobs are running already/);
  await eventually("six containers", () => own(r).length === MAX_JOBS);
  jobs[0]?.running.stop();
  await jobs[0]?.c.done;
  const again = collect(r);
  const next = r.executor.start(observe(["hold"]), again.callbacks);
  await eventually("a container for the new job", () => own(r).length === MAX_JOBS);
  assert.equal(again.exits.length, 0, "the new job was accepted");
  next.stop();
  for (const job of jobs.slice(1)) job.running.stop();
  await Promise.all([...jobs.slice(1).map((job) => job.c.done), again.done]);
  assert.deepEqual(own(r), []);
});

// --- Ending a job --------------------------------------------------------------------------------------

test("a stop ends the client, stops the container with a grace, and reports the exit only after the list no longer has it", async () => {
  const r = rig();
  const c = collect(r);
  const running = r.executor.start(observe(["hold-slow"]), c.callbacks);
  await eventually("the container", () => own(r).length === 1);
  const name = own(r)[0] as string;
  running.stop();
  running.stop();
  const result = await c.done;
  assert.equal(c.exits.length, 1);
  // A client ended by a signal is never a success.
  assert.deepEqual(result, { code: null, signal: "SIGTERM" });
  // This container shows for a while after the stop, and the kill and the delete do not change that.
  assert.deepEqual(r.commands(), [`stop ${name}`, `kill ${name}`, `delete ${name}`]);
  assert.deepEqual((r.calls().find((call) => call[0] === "stop") as string[]).slice(0, 3), ["stop", "--time", "2"]);
  const lists = c.listsAtExit ?? [];
  assert.ok(lists.length >= 2);
  assert.ok(!(lists.at(-1) as string[]).includes(name), "the last list before the exit does not have the container");
  assert.ok(lists.slice(0, -1).some((listed) => listed.includes(name)), "an earlier list still had it");
  assert.deepEqual(r.containers(), []);
});

test("a container that obeys the stop needs nothing more", async () => {
  const r = rig();
  const c = collect(r);
  const running = r.executor.start(observe(["hold"]), c.callbacks);
  await eventually("the container", () => own(r).length === 1);
  const name = own(r)[0] as string;
  running.stop();
  await c.done;
  assert.deepEqual(r.commands(), [`stop ${name}`]);
});

test("a container that ignores the stop is killed, and one that outlives the kill is deleted, in that order", async () => {
  const r = rig();
  const ignoring = collect(r);
  const first = r.executor.start(observe(["hold-ignore-stop"]), ignoring.callbacks);
  await eventually("the container", () => own(r).length === 1);
  const ignoringName = own(r)[0] as string;
  first.stop();
  await ignoring.done;
  assert.deepEqual(r.commands(), [`stop ${ignoringName}`, `kill ${ignoringName}`]);

  // A client that dies while its container lives on: the container is stopped, killed and deleted, and the client's own exit is reported.
  const orphan = collect(r);
  r.executor.start(observe(["orphan"]), orphan.callbacks);
  assert.deepEqual(await orphan.done, { code: 1, signal: null });
  const orphanName = r.commands().at(-1)?.split(" ")[1] as string;
  assert.deepEqual(r.commands().slice(2), [`stop ${orphanName}`, `kill ${orphanName}`, `delete ${orphanName}`]);
  assert.deepEqual(r.containers(), []);
});

test("a container that cannot be removed is reported as SIGKILL with one line, and is tried again before the next job", async () => {
  const logs: string[] = [];
  const r = rig({ removeBoundMs: 3000, log: (line) => logs.push(line) });
  const c = collect(r);
  const running = r.executor.start(observe(["hold-stuck"]), c.callbacks);
  await eventually("the container", () => own(r).length === 1);
  const name = own(r)[0] as string;
  running.stop();
  assert.deepEqual(await c.done, { code: null, signal: "SIGKILL" });
  assert.equal(c.err.join(""), "runner: the container could not be removed; reported as killed\n");
  assert.deepEqual(r.commands(), [`stop ${name}`, `kill ${name}`, `delete ${name}`]);
  assert.ok(logs.some((line) => line.includes(name) && line.includes("could not be removed")));
  // The next job first tries the leftover again; once it can go, the job runs.
  r.seed(name, "hold");
  const next = collect(r);
  r.executor.start(observe(["echo", "after"]), next.callbacks);
  assert.deepEqual(await next.done, { code: 0, signal: null });
  assert.equal(next.out.join(""), "after\n");
  assert.deepEqual(r.commands().slice(3), [`stop ${name}`]);
  assert.deepEqual(r.containers(), []);
});

test("after a job's client was ended by a stop, the next job sweeps the runner's prefix before it starts", async () => {
  const r = rig();
  const first = collect(r);
  const running = r.executor.start(observe(["hold"]), first.callbacks);
  await eventually("the container", () => own(r).length === 1);
  running.stop();
  await first.done;
  // A container the service registered late, after the list that said none was left.
  const late = `${containerPrefix("dev-1")}${"e".repeat(16)}`;
  r.seed(late, "hold");
  const next = collect(r);
  r.executor.start(observe(["echo", "swept"]), next.callbacks);
  assert.deepEqual(await next.done, { code: 0, signal: null });
  assert.ok(r.commands().includes(`stop ${late}`));
  assert.deepEqual(r.containers(), []);
  // A job that ended on its own leaves nothing to sweep: no stop is issued for the one after it.
  const before = r.commands().length;
  const third = collect(r);
  r.executor.start(observe(["echo", "plain"]), third.callbacks);
  await third.done;
  assert.equal(r.commands().length, before);
});

test("a job that starts while a sweep is running waits for it", async () => {
  const r = rig();
  const leftover = `${containerPrefix("dev-1")}${"f".repeat(16)}`;
  r.seed(leftover, "hold-slow");
  const sweep = r.executor.prepare();
  const c = collect(r);
  r.executor.start(observe(["echo", "after"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 0, signal: null });
  await sweep;
  const calls = r.calls().map((call) => call[0]);
  assert.ok(calls.indexOf("run") > calls.lastIndexOf("stop"), "the job started before the sweep had stopped the leftover");
  assert.deepEqual(r.containers(), []);
});

test("a stop that arrives before the container exists starts nothing", async () => {
  const r = rig();
  const c = collect(r);
  r.executor.start(observe(["hold"]), c.callbacks).stop();
  assert.deepEqual(await c.done, { code: 126, signal: null });
  assert.match(c.err.join(""), /the job was stopped first/);
  await pause(50);
  assert.equal(r.calls().filter((call) => call[0] === "run").length, 0);
  assert.equal(c.exits.length, 1);
});

test("the runner's own stop ends every job the same way before it exits", async () => {
  const r = rig();
  const exits: Exit[] = [];
  const manager = new JobManager(r.executor, { output: () => true, exit: (event) => exits.push(event) }, () => {});
  const send = manager.exec.bind(manager);
  const exec = { type: "exec" as const, profile: "observe" as const, timeoutMs: 60_000, outputCapBytes: 1000 };
  send({ ...exec, jobId: "a", argv: ["hold"] });
  send({ ...exec, jobId: "b", argv: ["hold-ignore-stop"] });
  await eventually("two containers", () => own(r).length === 2);
  manager.stopAll();
  await eventually("no job is live", () => manager.liveIds().length === 0);
  assert.deepEqual(own(r), []);
  assert.deepEqual(exits, [], "no exit is reported for a job the runner's stop ended");
});

test("through the job manager a timeout and a cancel end a container job and say why, and operate is refused", async () => {
  const r = rig();
  const exits = new Map<string, Exit>();
  const err: string[] = [];
  const manager = new JobManager(r.executor, { output: (_id, stream, data) => (stream === "stderr" && err.push(data.toString()), true), exit: (event) => exits.set(event.jobId, event) }, () => {});
  const send = manager.exec.bind(manager);
  const exec = { type: "exec" as const, outputCapBytes: 1000 };
  send({ ...exec, jobId: "t", profile: "observe", argv: ["hold"], timeoutMs: 1500 });
  send({ ...exec, jobId: "c", profile: "observe", argv: ["hold"], timeoutMs: 60_000 });
  send({ ...exec, jobId: "o", profile: "operate", argv: ["echo"], timeoutMs: 1000 });
  await pause(200);
  manager.cancel("c");
  await eventually("all three exits", () => exits.size === 3);
  assert.equal(exits.get("t")?.stoppedBy, "timeout");
  assert.equal(exits.get("c")?.stoppedBy, "cancel");
  assert.equal(exits.get("o")?.code, 126);
  assert.match(err.join(""), /operate profile is not enforced/);
  assert.deepEqual(own(r), []);
});

// --- Leftovers -------------------------------------------------------------------------------------------

test("at start every container with the runner's prefix that is not a live job is removed, and no other is touched", async () => {
  const r = rig();
  const prefix = containerPrefix("dev-1");
  const mine = [`${prefix}${"0".repeat(16)}`, `${prefix}${"a".repeat(16)}`];
  const others = [`${containerPrefix("dev-2")}${"0".repeat(16)}`, "alfred-runner-other", `${prefix}not-a-job`, "postgres", `${prefix}${"b".repeat(15)}`];
  for (const name of [...mine, ...others]) r.seed(name, "hold");
  await r.executor.prepare();
  assert.deepEqual(r.containers().sort(), others.sort());
  const touched = r.commands().map((command) => command.split(" ")[1]);
  assert.deepEqual([...new Set(touched)].sort(), mine.sort());
  assert.ok(r.calls().every((call) => call[0] !== "run"));
});

test("a live job's container survives a reconcile, and a leftover beside it goes", async () => {
  const r = rig();
  const live = collect(r);
  const running = r.executor.start(observe(["hold"]), live.callbacks);
  await eventually("the container", () => own(r).length === 1);
  const liveName = own(r)[0] as string;
  const leftover = `${containerPrefix("dev-1")}${"c".repeat(16)}`;
  r.seed(leftover, "hold");
  await r.executor.prepare();
  assert.deepEqual(r.containers().sort(), [liveName]);
  running.stop();
  await live.done;
});

test("with the service off at start nothing is removed, a line says so, and the leftovers are looked for again before the next job", async () => {
  const logs: string[] = [];
  const r = rig({ log: (line) => logs.push(line) });
  const leftover = `${containerPrefix("dev-1")}${"d".repeat(16)}`;
  r.seed(leftover, "hold");
  r.flag("list-fails");
  await r.executor.prepare();
  assert.ok(logs.some((line) => /could not be listed/.test(line)));
  assert.deepEqual(r.containers(), [leftover]);
  r.flag("list-fails", false);
  const c = collect(r);
  r.executor.start(observe(["echo", "x"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 0, signal: null });
  assert.deepEqual(r.containers(), []);
});

// --- The host's named operations, through the executor -------------------------------------------------

test("a first word that only starts with @host is an ordinary program and goes to the container", async () => {
  const r = rig();
  const c = collect(r);
  r.executor.start(observe(["@hostile"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 127, signal: null });
  const run = r.calls().find((call) => call[0] === "run") as string[];
  assert.equal(run.at(-1), "j@hostile");
});

test("an @host job never reaches the container program, and counts as a job while it runs", async () => {
  const table = new Map([["wait", { summary: "waits", steps: [{ command: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"] }] }]]);
  const r = rig({ hostOps: new HostOps({ table, env: { PATH: "/usr/bin:/bin" }, killGraceMs: 200 }) });
  const jobs = Array.from({ length: MAX_JOBS }, () => {
    const c = collect(r);
    return { c, running: r.executor.start(observe(["@host", "wait"]), c.callbacks) };
  });
  const extra = collect(r);
  r.executor.start(observe(["@host", "wait"]), extra.callbacks);
  assert.deepEqual(await extra.done, { code: 126, signal: null });
  assert.match(extra.err.join(""), /6 jobs are running already/);
  for (const job of jobs) job.running.stop();
  await Promise.all(jobs.map((job) => job.c.done));
  assert.deepEqual(r.calls(), [], "no container command ran");
});
