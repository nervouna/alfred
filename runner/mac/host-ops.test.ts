// The named operations: the fixed table pinned as data (never run here), and the
// machinery run against stand-in commands that are node itself.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { JobCallbacks, JobSpec, RunningJob } from "../executor.ts";
import { JobManager } from "../jobs.ts";
import type { Exit } from "../protocol.ts";
import { HOST_OPS, HostOps, failedLaunchdJobs, hostEnv, lastLines } from "./host-ops.ts";
import type { HostOp } from "./host-ops.ts";

const node = process.execPath;
const script = (source: string): HostOp["steps"][number] => ({ command: node, args: ["-e", source] });

function collect() {
  const c = { out: [] as string[], err: [] as string[], exits: [] as { code: number | null; signal: string | null }[], done: undefined as never as Promise<{ code: number | null; signal: string | null }>, callbacks: undefined as never as JobCallbacks };
  c.done = new Promise((resolve) => {
    c.callbacks = {
      output: (stream, data) => (stream === "stdout" ? c.out : c.err).push(data.toString()),
      exit: (result) => {
        c.exits.push(result);
        resolve(result);
      },
    };
  });
  return c;
}

const observe = (argv: string[], more: Partial<JobSpec> = {}): JobSpec => ({ profile: "observe", argv, ...more });

const table = new Map<string, HostOp>([
  ["hello", { summary: "prints a line", steps: [script('console.log("hello")')] }],
  ["fails", { summary: "exits 4", steps: [script("process.exit(4)")] }],
  ["two", { summary: "two steps, the first fails", steps: [script("process.exit(2)"), script('console.log("second")')] }],
  ["filtered", { summary: "uppercased", steps: [script('console.log("abc")')], filter: (text) => text.toUpperCase() }],
  ["wait", { summary: "never ends on its own", steps: [script("setTimeout(() => {}, 30000)")] }],
  ["env", { summary: "prints the environment", steps: [script("console.log(JSON.stringify(process.env))")] }],
]);

function ops(): HostOps {
  return new HostOps({ table, env: { PATH: "/usr/bin:/bin", MARKER: "kept" }, killGraceMs: 200 });
}

test("a job whose first word is not exactly @host is not the host's", () => {
  for (const argv of [["ls"], ["@hostile"], ["@HOST"], ["@host2", "disk"], [" @host"], [""]]) assert.equal(ops().start(observe(argv), collect().callbacks), undefined, JSON.stringify(argv));
});

test("@host alone prints the table, one line each", async () => {
  const c = collect();
  assert.ok(ops().start(observe(["@host"]), c.callbacks));
  assert.deepEqual(await c.done, { code: 0, signal: null });
  assert.equal(c.out.join(""), [...table].map(([name, op]) => `${name}  ${op.summary}\n`).join(""));
  assert.equal(c.out.join("").trimEnd().split("\n").length, table.size);
});

test("an operation runs its command, and its output and exit code come back", async () => {
  const ok = collect();
  ops().start(observe(["@host", "hello"]), ok.callbacks);
  assert.deepEqual(await ok.done, { code: 0, signal: null });
  assert.equal(ok.out.join(""), "hello\n");
  const bad = collect();
  ops().start(observe(["@host", "fails"]), bad.callbacks);
  assert.deepEqual(await bad.done, { code: 4, signal: null });
});

test("the steps of an operation run one after the other, each announced, and the first that failed decides the exit", async () => {
  const c = collect();
  ops().start(observe(["@host", "two"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 2, signal: null });
  const out = c.out.join("");
  assert.match(out, /^\$ .*\n\$ .*\nsecond\n$/);
});

test("a filter is applied to the whole standard output when the command is done", async () => {
  const c = collect();
  ops().start(observe(["@host", "filtered"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 0, signal: null });
  assert.equal(c.out.join(""), "ABC\n");
});

test("an unknown name, an extra argument, stdin or a cwd are refused with 126 and the command never runs", async () => {
  const refused: [JobSpec, RegExp][] = [
    [observe(["@host", "nope"]), /no host operation named "nope"/],
    [observe(["@host", ""]), /no host operation named ""/],
    [observe(["@host", "hello", "extra"]), /one operation name and nothing else/],
    [observe(["@host", "hello", ""]), /one operation name and nothing else/],
    [observe(["@host", "__proto__"]), /no host operation/],
    [observe(["@host", "constructor"]), /no host operation/],
    [observe(["@host", "hello"], { stdin: Buffer.from("x") }), /no stdin and no working directory/],
    [observe(["@host", "hello"], { cwd: "/" }), /no stdin and no working directory/],
    [observe(["@host"], { stdin: Buffer.from("x") }), /no stdin and no working directory/],
    [observe(["@host"], { cwd: "." }), /no stdin and no working directory/],
  ];
  for (const [spec, line] of refused) {
    const c = collect();
    assert.ok(ops().start(spec, c.callbacks));
    assert.deepEqual(await c.done, { code: 126, signal: null }, JSON.stringify(spec.argv));
    assert.match(c.err.join(""), line);
    assert.equal(c.out.join(""), "");
    assert.equal(c.exits.length, 1);
  }
  // The name in a refusal is cut, not echoed whole.
  const long = collect();
  ops().start(observe(["@host", "x".repeat(500)]), long.callbacks);
  await long.done;
  assert.ok(long.err.join("").length < 200);
});

test("a command gets the fixed environment given and nothing of the runner's own", async () => {
  process.env.ALFRED_HOST_OPS_TEST_SECRET = "leak";
  try {
    const c = collect();
    ops().start(observe(["@host", "env"]), c.callbacks);
    await c.done;
    const seen = JSON.parse(c.out.join("")) as Record<string, string>;
    assert.equal(seen.PATH, "/usr/bin:/bin");
    assert.equal(seen.MARKER, "kept");
    // (macOS adds its own text-encoding variable to every process.)
    assert.deepEqual(Object.keys(seen).filter((key) => !["PATH", "MARKER", "__CF_USER_TEXT_ENCODING"].includes(key)), []);
  } finally {
    delete process.env.ALFRED_HOST_OPS_TEST_SECRET;
  }
});

test("stopping an operation ends the command's whole process group, between steps too", async () => {
  const c = collect();
  const running = ops().start(observe(["@host", "wait"]), c.callbacks);
  await new Promise((resolve) => setTimeout(resolve, 100));
  running?.stop();
  const result = await c.done;
  assert.notDeepEqual(result, { code: 0, signal: null });
  assert.equal(c.exits.length, 1);

  const stopped = new HostOps({ table: new Map([["two", table.get("two") as HostOp]]), env: {} });
  const d = collect();
  const second = stopped.start(observe(["@host", "two"]), d.callbacks);
  second?.stop();
  await d.done;
  assert.equal(d.out.join("").includes("second"), false, "the second step did not start");
});

test("the table is the eleven read-only operations, each an absolute command with fixed arguments and none using sudo", () => {
  assert.deepEqual([...HOST_OPS.keys()], ["disk", "apfs", "uptime", "os-version", "power", "launchd-failed", "brew-outdated", "brew-services", "time-machine", "software-updates", "log-errors"]);
  for (const [name, op] of HOST_OPS) {
    assert.ok(op.summary.length > 0 && !op.summary.includes("\n"), name);
    assert.ok(op.steps.length >= 1, name);
    for (const step of op.steps) {
      assert.ok(path.isAbsolute(step.command), `${name}: ${step.command}`);
      assert.ok(![step.command, ...step.args].includes("sudo"), name);
      assert.notEqual(path.basename(step.command), "sudo");
      assert.notEqual(path.basename(step.command), "sh");
      assert.notEqual(path.basename(step.command), "bash");
    }
  }
  assert.deepEqual(HOST_OPS.get("brew-outdated")?.steps, [{ command: "/opt/homebrew/bin/brew", args: ["outdated"] }]);
  assert.deepEqual(HOST_OPS.get("brew-services")?.steps, [{ command: "/opt/homebrew/bin/brew", args: ["services", "list"] }]);
  assert.deepEqual(HOST_OPS.get("launchd-failed")?.steps, [{ command: "/bin/launchctl", args: ["list"] }]);
  assert.ok(HOST_OPS.get("launchd-failed")?.filter, "the failed jobs are picked out in code, not in a shell");
  assert.deepEqual(HOST_OPS.get("log-errors")?.steps[0]?.args.slice(0, 3), ["show", "--last", "5m"]);
  assert.equal(HOST_OPS.get("software-updates")?.steps[0]?.command, "/usr/sbin/softwareupdate");
  assert.deepEqual(HOST_OPS.get("time-machine")?.steps.map((step) => step.args[0]), ["destinationinfo", "status"]);
});

test("the host environment keeps Homebrew from updating itself", () => {
  const env = hostEnv();
  assert.equal(env.HOMEBREW_NO_AUTO_UPDATE, "1");
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "HOMEBREW_NO_ANALYTICS", "HOMEBREW_NO_AUTO_UPDATE", "HOMEBREW_NO_ENV_HINTS", "HOMEBREW_NO_INSTALL_CLEANUP", "LANG", "PATH"]);
});

test("failedLaunchdJobs keeps the header and the jobs whose status is not 0", () => {
  const text = ["PID\tStatus\tLabel", "-\t0\tcom.example.fine", "812\t0\tcom.example.running", "-\t78\tcom.example.broken", "-\t-9\tcom.example.killed", ""].join("\n");
  assert.equal(failedLaunchdJobs(text), "PID\tStatus\tLabel\n-\t78\tcom.example.broken\n-\t-9\tcom.example.killed\n");
  assert.equal(failedLaunchdJobs("PID\tStatus\tLabel\n-\t0\tcom.example.fine\n"), "no launchd job has a failed exit status\n");
});

test("lastLines keeps the end of a long output", () => {
  assert.equal(lastLines(2)("a\nb\nc\nd\n"), "c\nd\n");
  assert.equal(lastLines(5)("a\nb\n"), "a\nb\n");
});

test("the output held for a filter is bounded, and the oldest goes first", async () => {
  const long: HostOp = { summary: "many lines", steps: [script('for (let i = 0; i < 200000; i++) console.log("line " + i)')], filter: (text) => `${text.length} ${text.trimEnd().split("\n").at(-1)}` };
  const c = collect();
  new HostOps({ table: new Map([["long", long]]), maxHeldBytes: 256 * 1024 }).start(observe(["@host", "long"]), c.callbacks);
  assert.deepEqual(await c.done, { code: 0, signal: null });
  const [length, ...last] = c.out.join("").split(" ");
  assert.ok(Number(length) <= 256 * 1024, length);
  assert.equal(last.join(" "), "line 199999");
});

test("through the job manager, a first line that reaches the output cap ends the operation before its command runs", async () => {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "host-ops-")), "ran");
  const step = script(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""); setTimeout(() => {}, 30000)`);
  const host = new HostOps({ table: new Map([["long", { summary: "two steps", steps: [step, step] }]]), killGraceMs: 200 });
  const executor = { enforces: ["observe"] as const, start: (spec: JobSpec, cb: JobCallbacks) => host.start(spec, cb) as RunningJob };
  const exit = await new Promise<Exit>((resolve) => {
    const manager = new JobManager(executor, { output: () => true, exit: resolve }, () => {});
    const submit = manager.exec.bind(manager);
    submit({ type: "exec", jobId: "cap", profile: "observe", argv: ["@host", "long"], timeoutMs: 20_000, outputCapBytes: 1 });
  });
  assert.equal(exit.stoppedBy, "output-cap");
  assert.notEqual(exit.code, 0);
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(path.dirname(marker), { recursive: true });
});

test("an operation stopped before its command starts never runs it and is not a success", async () => {
  const c = collect();
  ops().start(observe(["@host", "hello"]), c.callbacks)?.stop();
  assert.deepEqual(await c.done, { code: null, signal: "SIGTERM" });
  assert.deepEqual(c.out, []);
});
