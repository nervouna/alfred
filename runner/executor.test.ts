import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { ProcessGroupExecutor } from "./executor.ts";
import { JobManager } from "./jobs.ts";
import type { Exec, Exit } from "./protocol.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-exec-")));
const work = path.join(root, "work");
const outside = path.join(root, "outside");
fs.mkdirSync(path.join(work, "sub"), { recursive: true });
fs.mkdirSync(outside);

const pids = new Set<number>();
after(() => {
  // Whatever a test failed to stop is stopped by its pid.
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

interface Collected {
  manager: JobManager;
  output(jobId: string, stream?: "stdout" | "stderr"): string;
  exit(jobId: string): Promise<Exit>;
  lines: string[];
}

/** A job manager over the real executor, with a sink that remembers what it was given. */
function collect(opts: { killGraceMs?: number; bound?: number; enforcement?: "closed" } = {}): Collected {
  const outputs = new Map<string, Buffer[]>();
  const exits = new Map<string, Exit>();
  const waiters = new Map<string, (e: Exit) => void>();
  const lines: string[] = [];
  let held = 0;
  const executor = new ProcessGroupExecutor({ workRoot: work, killGraceMs: opts.killGraceMs ?? 500 });
  // These tests run jobs on the generic executor, which enforces no profile: only the test-only setting lets them start.
  const manager = new JobManager(
    executor,
    {
      output(jobId, stream, data) {
        if (opts.bound !== undefined && held + data.length > opts.bound) return false;
        held += data.length;
        const key = `${jobId}/${stream}`;
        outputs.set(key, [...(outputs.get(key) ?? []), Buffer.from(data)]);
        return true;
      },
      exit(event) {
        exits.set(event.jobId, event);
        waiters.get(event.jobId)?.(event);
      },
    },
    (line) => lines.push(line),
    { unenforcedProfiles: opts.enforcement !== "closed" },
  );
  return {
    manager,
    lines,
    output: (jobId, stream = "stdout") => Buffer.concat(outputs.get(`${jobId}/${stream}`) ?? []).toString(),
    exit: (jobId) =>
      new Promise<Exit>((resolve, reject) => {
        const have = exits.get(jobId);
        if (have) return resolve(have);
        const timer = setTimeout(() => reject(new Error(`no exit for ${jobId}`)), 20_000);
        waiters.set(jobId, (e) => {
          clearTimeout(timer);
          resolve(e);
        });
      }),
  };
}

function exec(jobId: string, argv: string[], over: Partial<Exec> = {}): Exec {
  return { type: "exec", jobId, profile: "observe", argv, timeoutMs: 30_000, outputCapBytes: 1_048_576, ...over };
}

/** Whether the process still runs: a zombie (killed, not yet reaped, as under a PID 1 that reaps nothing) does not. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const state =
      process.platform === "linux"
        ? (fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop() ?? "").charAt(0)
        : execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().charAt(0);
    return state !== "Z" && state !== "";
  } catch {
    // Gone between the two checks.
    return false;
  }
}

async function until(check: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The leader and two children, each sleeping, with their pids written to a file. */
function tree(file: string): string[] {
  return ["sh", "-c", `sleep 100 & echo $! >> ${file}; sleep 100 & echo $! >> ${file}; echo $$ >> ${file}; wait`];
}

async function treePids(file: string): Promise<number[]> {
  const read = () => (fs.existsSync(path.join(work, file)) ? fs.readFileSync(path.join(work, file), "utf8").split("\n").filter(Boolean).map(Number) : []);
  await until(() => read().length === 3, "the three processes of the tree");
  const found = read();
  for (const pid of found) pids.add(pid);
  return found;
}

async function gone(found: number[]): Promise<void> {
  await until(() => found.every((pid) => !alive(pid)), `processes ${found.join(", ")} to be gone`, 5000);
}

test("a job's exit code, stdout and stderr come back, and it runs in the work root", async () => {
  const c = collect();
  c.manager.exec(exec("j1", ["sh", "-c", "echo hi; echo err >&2; pwd; exit 3"]));
  const exit = await c.exit("j1");
  assert.equal(exit.code, 3);
  assert.equal(exit.signal, null);
  assert.equal(exit.stoppedBy, null);
  assert.equal(exit.truncated, false);
  assert.equal(c.output("j1"), `hi\n${work}\n`);
  assert.equal(c.output("j1", "stderr"), "err\n");
  assert.deepEqual(c.manager.liveIds(), []);
});

test("a job gets a minimal environment, never the runner's own", async () => {
  process.env.RUNNER_TEST_SECRET = "must-not-reach-a-job";
  try {
    const c = collect();
    c.manager.exec(exec("env1", ["env"]));
    await c.exit("env1");
    const env = Object.fromEntries(c.output("env1").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    assert.equal(env.HOME, work);
    assert.ok(env.PATH && env.LANG);
    assert.equal(env.RUNNER_TEST_SECRET, undefined);
    assert.ok(Object.keys(env).every((k) => ["PATH", "HOME", "LANG", "PWD", "SHLVL", "_", "OLDPWD"].includes(k)), Object.keys(env).join(","));
  } finally {
    delete process.env.RUNNER_TEST_SECRET;
  }
});

test("a program that does not exist exits 127", async () => {
  const c = collect();
  c.manager.exec(exec("nf", ["no-such-program-here"]));
  const exit = await c.exit("nf");
  assert.equal(exit.code, 127);
  assert.match(c.output("nf", "stderr"), /not started/);
});

test("arguments past the system's limit, which the protocol allows, exit 126 and leave the executor working", () => {
  // 256 arguments of 8192 characters fit the protocol and are past ARG_MAX once the stack is 2 MiB: Linux allows a quarter of
  // the stack (512 KiB), macOS 1 MiB whatever the stack. The case runs in a child under that limit, so it does not depend on the host.
  const executor = new URL("./executor.ts", import.meta.url).href;
  const script = `
    const { ProcessGroupExecutor } = await import(${JSON.stringify(executor)});
    const ex = new ProcessGroupExecutor({ workRoot: ${JSON.stringify(work)} });
    const run = (argv) => new Promise((done) => {
      let err = "";
      ex.start({ argv, timeoutMs: 10000, outputCapBytes: 1 << 20 }, { output: (_s, d) => { err += d; }, exit: (r) => done({ code: r.code, err }) });
    });
    const big = await run(["true", ...Array.from({ length: 255 }, () => "x".repeat(8192))]);
    const after = await run(["sh", "-c", "exit 4"]);
    console.log(JSON.stringify({ big, after }));
  `;
  const out = execFileSync("sh", ["-c", 'ulimit -s 2048 && exec "$0" --input-type=module -e "$1"', process.execPath, script], { encoding: "utf8" });
  const { big, after } = JSON.parse(out) as { big: { code: number; err: string }; after: { code: number } };
  assert.equal(big.code, 126);
  assert.match(big.err, /not started: E2BIG/);
  assert.equal(after.code, 4);
});

for (const [name, reason] of [["a timeout", "timeout"], ["a cancel", "cancel"], ["the output cap", "output-cap"]] as const) {
  test(`${name} stops a three-process tree with no survivor`, async () => {
    const c = collect();
    const file = `pids-${reason}`;
    const noisy = reason === "output-cap";
    // The cap case needs output, so the leader also writes a lot once the tree is up.
    const argv = noisy ? ["sh", "-c", `sleep 100 & echo $! >> ${file}; sleep 100 & echo $! >> ${file}; echo $$ >> ${file}; while true; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done`] : tree(file);
    c.manager.exec(exec(reason, argv, { timeoutMs: reason === "timeout" ? 700 : 30_000, outputCapBytes: noisy ? 5000 : 1_048_576 }));
    const found = await treePids(file);
    if (reason === "cancel") c.manager.cancel(reason);
    const exit = await c.exit(reason);
    assert.equal(exit.stoppedBy, reason);
    assert.equal(exit.truncated, noisy);
    assert.equal(exit.code === null, exit.signal !== null);
    assert.ok(exit.signal === "SIGTERM" || exit.signal === "SIGKILL", `signal ${exit.signal}`);
    await gone(found);
    if (noisy) assert.ok(c.output(reason).length <= 5000, "no more than the cap was kept");
  });
}

test("a job that ignores SIGTERM is killed after the grace", async () => {
  const c = collect({ killGraceMs: 300 });
  c.manager.exec(exec("stubborn", ["sh", "-c", `trap '' TERM; echo $$ > stubborn.pid; while true; do sleep 1; done`]));
  await until(() => fs.existsSync(path.join(work, "stubborn.pid")) && fs.readFileSync(path.join(work, "stubborn.pid"), "utf8").trim() !== "", "the pid file");
  const pid = Number(fs.readFileSync(path.join(work, "stubborn.pid"), "utf8"));
  pids.add(pid);
  const started = Date.now();
  c.manager.cancel("stubborn");
  const exit = await c.exit("stubborn");
  assert.equal(exit.stoppedBy, "cancel");
  assert.equal(exit.signal, "SIGKILL");
  assert.ok(Date.now() - started >= 250, "SIGKILL waited for the grace");
  await gone([pid]);
});

test("a leader that exits with a background child still running is reported at once, and the child is killed", async () => {
  const c = collect();
  // The child keeps the job's pipes open, as a daemon that was not detached does.
  c.manager.exec(exec("lead", ["sh", "-c", "sleep 100 & echo $! > child.pid; echo done"]));
  const started = Date.now();
  const exit = await c.exit("lead");
  assert.ok(Date.now() - started < 5000, "the exit did not wait for the child");
  assert.equal(exit.code, 0);
  assert.equal(c.output("lead"), "done\n");
  const pid = Number(fs.readFileSync(path.join(work, "child.pid"), "utf8"));
  pids.add(pid);
  await gone([pid]);
});

test("a cancel for an unknown job is ignored, and an exec for a live job id is ignored and logged", async () => {
  const c = collect();
  c.manager.cancel("never-started");
  c.manager.exec(exec("dup", ["sleep", "100"]));
  c.manager.exec(exec("dup", ["sh", "-c", "echo second > second.txt"]));
  assert.deepEqual(c.manager.liveIds(), ["dup"]);
  assert.ok(c.lines.some((l) => l.includes("dup") && l.includes("already running")));
  c.manager.cancel("dup");
  const exit = await c.exit("dup");
  assert.equal(exit.stoppedBy, "cancel");
  assert.equal(fs.existsSync(path.join(work, "second.txt")), false, "the second exec did not run");
});

test("a cwd inside the work root is used; .., an outside path and a symlink out are refused with 126 and never start", async () => {
  const c = collect();
  c.manager.exec(exec("inside", ["pwd"], { cwd: "sub" }));
  assert.equal((await c.exit("inside")).code, 0);
  assert.equal(c.output("inside"), `${path.join(work, "sub")}\n`);

  fs.symlinkSync(outside, path.join(work, "escape"));
  const marker = path.join(outside, "marker");
  const attempts: [string, string][] = [
    ["dotdot", ".."],
    ["dotdot-deep", "sub/../.."],
    ["absolute", outside],
    ["symlink", "escape"],
    ["missing", "no/such/dir"],
  ];
  for (const [id, cwd] of attempts) {
    c.manager.exec(exec(id, ["sh", "-c", `touch ${marker}`], { cwd }));
    const exit = await c.exit(id);
    assert.equal(exit.code, 126, id);
    assert.equal(exit.signal, null, id);
    assert.match(c.output(id, "stderr"), /^runner: not started: .+\n$/, id);
    assert.equal(c.output(id, "stderr").trim().split("\n").length, 1, `${id}: one line`);
  }
  // Give a job that should not have started time to have run.
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fs.existsSync(marker), false, "the marker command did not run");
});

test("output past the bound is dropped for good, with the exit marked truncated", async () => {
  const c = collect({ bound: 10 });
  c.manager.exec(exec("bound", ["sh", "-c", "printf aaaaaaaa; sleep 0.2; printf bbbbbbbb; printf c"]));
  const exit = await c.exit("bound");
  assert.equal(exit.truncated, true);
  assert.equal(exit.stoppedBy, null);
  assert.equal(c.output("bound"), "aaaaaaaa");
});

test("the generic executor enforces no profile, and the runner refuses every observe and operate job with 126 unless the test-only setting is on", async () => {
  assert.deepEqual(new ProcessGroupExecutor({ workRoot: work }).enforces, []);
  const marker = path.join(work, "profile-marker");
  for (const profile of ["observe", "operate"] as const) {
    const closed = collect({ enforcement: "closed" });
    const id = `closed-${profile}`;
    closed.manager.exec(exec(id, ["sh", "-c", `touch ${marker}`], { profile }));
    const exit = await closed.exit(id);
    assert.equal(exit.code, 126, profile);
    assert.equal(exit.signal, null, profile);
    assert.equal(exit.stoppedBy, null, profile);
    assert.match(closed.output(id, "stderr"), /^runner: not started: the (observe|operate) profile is not enforced on this runner\n$/, profile);
    assert.equal(closed.output(id, "stderr").trim().split("\n").length, 1, `${profile}: one line`);
    assert.equal(closed.output(id), "", `${profile}: no stdout`);
  }
  // Give a job that should not have started time to have run.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(marker), false, "the marker command did not run");

  // With the setting on, the same job runs.
  const open = collect();
  open.manager.exec(exec("open", ["sh", "-c", `touch ${marker}; echo ran`], { profile: "operate" }));
  const exit = await open.exit("open");
  assert.equal(exit.code, 0);
  assert.equal(open.output("open"), "ran\n");
  assert.equal(fs.existsSync(marker), true);
});

test("an executor that declares a profile runs a job under it with no setting, and the profile it does not declare is refused", async () => {
  const started: string[] = [];
  const exits: Exit[] = [];
  const executor = {
    enforces: ["observe"] as const,
    start(spec: { profile: string }, cb: { exit(r: { code: number | null; signal: string | null }): void }) {
      started.push(spec.profile);
      queueMicrotask(() => cb.exit({ code: 0, signal: null }));
      return { stop() {} };
    },
  };
  const manager = new JobManager(executor, { output: () => true, exit: (e) => exits.push(e) }, () => {});
  manager.exec(exec("a", ["x"], { profile: "observe" }));
  manager.exec(exec("b", ["x"], { profile: "operate" }));
  await until(() => exits.length === 2, "both exits");
  assert.deepEqual(started, ["observe"]);
  assert.equal(exits.find((e) => e.jobId === "a")?.code, 0);
  assert.equal(exits.find((e) => e.jobId === "b")?.code, 126);
});

test("a job's stdin reaches the process and is then closed; without stdin the process reads an empty input", async () => {
  const c = collect();
  const text = "héllo\nsecond line, no newline at the end";
  c.manager.exec(exec("in1", ["cat"], { stdin: Buffer.from(text).toString("base64") }));
  const exit = await c.exit("in1");
  assert.equal(exit.code, 0, "cat only ends because the input was closed");
  assert.equal(c.output("in1"), text);

  c.manager.exec(exec("in2", ["cat"], { stdin: "" }));
  assert.equal((await c.exit("in2")).code, 0);
  assert.equal(c.output("in2"), "");

  c.manager.exec(exec("in3", ["cat"]));
  assert.equal((await c.exit("in3")).code, 0, "no stdin: the input is empty, not open");
  assert.equal(c.output("in3"), "");

  // The largest input goes through whole.
  const big = Buffer.alloc(1024 * 1024, "x");
  c.manager.exec(exec("in4", ["wc", "-c"], { stdin: big.toString("base64") }));
  await c.exit("in4");
  assert.equal(Number.parseInt(c.output("in4").trim(), 10), big.length);
});

test("a process that never reads its stdin still exits normally, whatever the input", async () => {
  const c = collect();
  c.manager.exec(exec("deaf", ["sh", "-c", "exit 4"], { stdin: Buffer.alloc(512 * 1024, "y").toString("base64") }));
  const exit = await c.exit("deaf");
  assert.equal(exit.code, 4);
  assert.equal(exit.signal, null);
});

test("a job refused for its profile never has its stdin written: the command does not start", async () => {
  const marker = path.join(work, "stdin-marker");
  const closed = collect({ enforcement: "closed" });
  closed.manager.exec(exec("refused-in", ["sh", "-c", `cat > ${marker}`], { profile: "operate", stdin: Buffer.from("secret").toString("base64") }));
  const exit = await closed.exit("refused-in");
  assert.equal(exit.code, 126);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fs.existsSync(marker), false, "nothing was written");
});
