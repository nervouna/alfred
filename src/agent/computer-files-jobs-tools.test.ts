// computer_read, computer_write, computer_start, computer_status and computer_cancel (docs/computers.md, "The tools"):
// over a real job hub and a fake runner on a socket. The adversarial path tests wire the fake runner to the real
// executor of runner/ with its test-only setting, so the commands really run in a scratch directory.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { TestContext } from "node:test";

import { z } from "zod";

import { appOutbound } from "../channels.ts";
import { ProcessGroupExecutor } from "../../runner/executor.ts";
import { JobManager } from "../../runner/jobs.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
// Unix socket paths are short-limited: keep the temp dir shallow.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { startApi } = await import("../api/server.ts");
const { ComputerAccess } = await import("../computers/access.ts");
const { FakeRunner } = await import("../computers/fake-runner.ts");
const { JobHub } = await import("../computers/hub.ts");
const { cancelJobsOnReducedAccess } = await import("../computers/revoke.ts");
const { EventLog } = await import("../events.ts");
const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { APPEND_SCRIPT, READ_MAX_BYTES, READ_SCRIPT, WRITE_MAX_BYTES, WRITE_SCRIPT, computerExecToolDefinitions, decodeWindow, readArgv, writeArgv } = await import("./computer-exec-tools.ts");
import type { HubOptions } from "../computers/hub.ts";

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
}
const textOf = (r: Result) => r.content.map((c) => c.text).join("\n");

let stacks = 0;

type Profile = "observe" | "operate";

/** A hub on a socket with a fake runner as the computer "laptop1", a grant store on a temp log, and a way to get the tools of any bot. */
async function setup(t: TestContext, opts: { hub?: HubOptions; grants?: Record<string, Profile> } = {}) {
  const n = stacks++;
  const socket = path.join(tmp, `s${n}`, "a.sock");
  const hub = new JobHub(opts.hub);
  const close = await startApi({
    socket,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
    events: { lastId: () => 0, readSince: () => [], subscribe: () => () => {} },
    computers: hub,
  });
  const runner = new FakeRunner({ socket, deviceId: "laptop1" });
  t.after(async () => {
    runner.drop();
    hub.close();
    await close();
  });
  assert.equal(await runner.connect(), 200);
  await runner.waitFor((m) => m.type === "hello", "the greeting");
  const log = path.join(tmp, `events-${n}.jsonl`);
  const events = new EventLog(log);
  const access = new ComputerAccess({ events });
  for (const [botId, profile] of Object.entries(opts.grants ?? { x: "operate" })) access.record({ botId, computerId: "laptop1", computerName: "laptop1", profile: profile as Profile });
  /** The tools of one bot's run: `call(name, input)` runs one as the SDK would. */
  const as = (botId: string, run: { unattended?: boolean; signal?: AbortSignal } = {}) => {
    const tools = computerExecToolDefinitions({ access, hub, botId, unattended: run.unattended ?? false, runId: "k4m9xq", signal: run.signal });
    return async (name: string, input: Record<string, unknown>): Promise<Result> => {
      const def = tools.find((d) => d.name === name);
      assert.ok(def, name);
      return (await def.handler(z.object(def.inputSchema).parse(input) as never, {})) as Result;
    };
  };
  const recorded = () => events.readSince(0).flatMap((e) => (e.type === "computer.exec" ? [e.data] : []));
  return { hub, runner, access, as, recorded, log };
}

/** Wires the fake runner to the real executor in a scratch directory: each `exec` it receives runs for real. */
function realExecutor(runner: InstanceType<typeof FakeRunner>, workRoot: string) {
  let chain: Promise<unknown> = Promise.resolve();
  const post = (events: unknown[]) => {
    chain = chain.then(() => runner.post(events));
  };
  const manager = new JobManager(
    new ProcessGroupExecutor({ workRoot, killGraceMs: 200 }),
    { output: (jobId, stream, data) => (post([FakeRunner.output(jobId, data, stream)]), true), exit: (event) => post([event]) },
    () => {},
    { unenforcedProfiles: true },
  );
  runner.onMessage = (m) => {
    if (m.type === "exec") manager.exec(m);
    if (m.type === "cancel") manager.cancel(m.jobId);
  };
  return { settled: () => chain };
}

function scratch(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

const BOT = {
  id: "x",
  name: "X",
  description: "d",
  instructions: "i",
  model: "haiku" as const,
  runBudgetUsd: 1,
  tools: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

// --- Paths are arguments ---------------------------------------------------------------------

test("a path is an argv element of a fixed script, never part of the shell text", () => {
  for (const file of ["plain.txt", "$(touch marker)", "-rf", "; touch marker", "`touch marker`", "a'b\"c", "x\ny"]) {
    const read = readArgv(file, 10, 20);
    assert.deepEqual(read, ["sh", "-c", READ_SCRIPT, "sh", file, "11", "20"]);
    assert.equal(read.indexOf(file), 4);
    assert.equal(read[2], READ_SCRIPT, "the script is the same whatever the path");
    assert.deepEqual(writeArgv(file, false), ["sh", "-c", WRITE_SCRIPT, "sh", file]);
    assert.deepEqual(writeArgv(file, true), ["sh", "-c", APPEND_SCRIPT, "sh", file]);
  }
  for (const script of [READ_SCRIPT, WRITE_SCRIPT, APPEND_SCRIPT]) assert.match(script, /^[^$]*(\$[123][^$]*)+$/, "the scripts only name their positional parameters");
});

test("the runner receives the path as an argument beside a fixed script, for a read and a write", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  const file = "$(touch marker)";
  const reading = call("computer_read", { computer: "laptop1", path: file });
  const readId = await s.runner.nextJob();
  assert.deepEqual(s.runner.of("exec")[0]?.argv, ["sh", "-c", READ_SCRIPT, "sh", file, "1", "65536"]);
  await s.runner.post([FakeRunner.output(readId, "5\nhello"), FakeRunner.exit(readId)]);
  await reading;
  const writing = call("computer_write", { computer: "laptop1", path: file, content: "x" });
  const writeId = await s.runner.nextJob(2);
  assert.deepEqual(s.runner.of("exec")[1]?.argv, ["sh", "-c", WRITE_SCRIPT, "sh", file]);
  await s.runner.post([FakeRunner.exit(writeId)]);
  await writing;
});

test("a path of $(touch marker), of -rf, of a semicolon or backticks creates no marker and is a file name, in a read and a write, on the real executor", async (t) => {
  const s = await setup(t);
  const work = scratch("adversarial");
  const bridge = realExecutor(s.runner, work);
  const call = s.as("x");
  const names = ["$(touch marker)", "-rf", "; touch marker", "`touch marker`", "a && touch marker", "--help", "-"];
  for (const [i, name] of names.entries()) {
    const content = `content of ${i}\n`;
    const wrote = await call("computer_write", { computer: "laptop1", path: name, content });
    assert.equal(wrote.isError, undefined, `${name}: ${textOf(wrote)}`);
    assert.equal(fs.readFileSync(path.join(work, name), "utf8"), content, `${name} is a file of that name`);
    const read = await call("computer_read", { computer: "laptop1", path: name });
    assert.equal(read.isError, undefined, `${name}: ${textOf(read)}`);
    assert.ok(textOf(read).endsWith(`:\n${content}`), `${name}: ${textOf(read)}`);
    assert.match(textOf(read), new RegExp(`${content.length} bytes in the file`));
  }
  await bridge.settled();
  assert.equal(fs.existsSync(path.join(work, "marker")), false, "no marker was created by any of the paths");
  assert.deepEqual(fs.readdirSync(work).sort(), [...names].sort(), "only the named files exist");
  assert.equal(fs.existsSync(path.join(work, "..", "marker")), false);
});

// --- computer_read -----------------------------------------------------------------------------

test("a read honours offset and maxBytes, gives the file's size, and stops at the 256 KiB ceiling", async (t) => {
  const s = await setup(t);
  const work = scratch("read");
  realExecutor(s.runner, work);
  const call = s.as("x");
  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  fs.writeFileSync(path.join(work, "letters.txt"), alphabet);
  const middle = await call("computer_read", { computer: "laptop1", path: "letters.txt", offset: 3, maxBytes: 5 });
  assert.equal(textOf(middle), '"letters.txt": 26 bytes in the file; bytes 3 to 8:\ndefgh');
  const whole = await call("computer_read", { computer: "laptop1", path: "letters.txt" });
  assert.equal(textOf(whole), `"letters.txt": 26 bytes in the file; bytes 0 to 26:\n${alphabet}`);
  const past = await call("computer_read", { computer: "laptop1", path: "letters.txt", offset: 99 });
  assert.equal(textOf(past), '"letters.txt": 26 bytes in the file; nothing at offset 99.');

  const big = Buffer.alloc(400 * 1024, "abcdefghij");
  fs.writeFileSync(path.join(work, "big.txt"), big);
  const dflt = await call("computer_read", { computer: "laptop1", path: "big.txt" });
  assert.match(textOf(dflt), /^"big\.txt": 409600 bytes in the file; bytes 0 to 65536:\n/);
  assert.equal(textOf(dflt).split(":\n")[1]?.length, 64 * 1024);
  const max = await call("computer_read", { computer: "laptop1", path: "big.txt", maxBytes: READ_MAX_BYTES });
  assert.equal(textOf(max).split(":\n")[1]?.length, 256 * 1024);
  assert.equal(READ_MAX_BYTES, 256 * 1024);
  await assert.rejects(call("computer_read", { computer: "laptop1", path: "big.txt", maxBytes: READ_MAX_BYTES + 1 }), "the ceiling is in the tool's schema");
  const deep = await call("computer_read", { computer: "laptop1", path: "big.txt", offset: 400 * 1024 - 10, maxBytes: 100 });
  assert.match(textOf(deep), /bytes 409590 to 409600:\n.{10}$/s);
});

test("binary content is reported as binary with its size and none of its bytes; a window cut inside a character is still text", async (t) => {
  const s = await setup(t);
  const work = scratch("binary");
  realExecutor(s.runner, work);
  const call = s.as("x");
  fs.writeFileSync(path.join(work, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x01, 0x80]));
  const blob = await call("computer_read", { computer: "laptop1", path: "blob.bin" });
  assert.equal(textOf(blob), '"blob.bin": 9 bytes in the file; binary, 9 bytes (not shown).');
  fs.writeFileSync(path.join(work, "nul.txt"), "text\0with a nul");
  assert.match(textOf(await call("computer_read", { computer: "laptop1", path: "nul.txt" })), /binary, 15 bytes/);

  // Four-byte and two-byte characters cut by the window at either end are not binary.
  fs.writeFileSync(path.join(work, "cjk.txt"), "日本語のテキスト");
  const cut = await call("computer_read", { computer: "laptop1", path: "cjk.txt", offset: 1, maxBytes: 8 });
  assert.equal(cut.isError, undefined);
  assert.ok(textOf(cut).endsWith(":\n本語"), textOf(cut));
  assert.equal(decodeWindow(Buffer.from([0xff, 0xfe]), false, false), undefined);
  assert.equal(decodeWindow(Buffer.from("é"), false, false)?.text, "é");
});

test("a read of a file that does not exist reports the failure, not content", async (t) => {
  const s = await setup(t);
  realExecutor(s.runner, scratch("missing"));
  const result = await s.as("x")("computer_read", { computer: "laptop1", path: "nope.txt" });
  assert.equal(result.isError, true);
  // The shell's code for a failed redirect differs by platform (1 on macOS, 2 for dash).
  assert.match(textOf(result), /Could not read "nope\.txt": exit code [12] /);
});

test("a read is allowed in an observe grant and in an unattended run, and goes down under observe", async (t) => {
  for (const [grant, unattended] of [["observe", false], ["operate", true]] as const) {
    const s = await setup(t, { grants: { x: grant } });
    const reading = s.as("x", { unattended })("computer_read", { computer: "laptop1", path: "/etc/hostname" });
    const jobId = await s.runner.nextJob();
    assert.equal(s.runner.of("exec")[0]?.profile, "observe");
    await s.runner.post([FakeRunner.output(jobId, "4\nbox\n"), FakeRunner.exit(jobId)]);
    assert.match(textOf(await reading), /4 bytes in the file; bytes 0 to 4:\nbox\n$/);
  }
});

// --- computer_write ----------------------------------------------------------------------------

test("a write is refused before the hub in a scheduled task, a watcher run, a webhook run and a revision run, and in an observe grant", async (t) => {
  prepareWorkspace();
  // A watcher's and a webhook's run are runs of a task (docs/computers.md): the same `task` parameter as a schedule's.
  const runs = { "a scheduled task": { task: { budgetUsd: 1 } }, "a watcher run": { task: { budgetUsd: 1 } }, "a webhook run": { task: { budgetUsd: 1 } }, "a revision run": { revision: { budgetUsd: 1 } } } as const;
  for (const [what, run] of Object.entries(runs)) {
    const s = await setup(t, { grants: { x: "operate" } });
    const options = agentOptions({ out: appOutbound(), model: "sonnet", computerAccess: { access: s.access, hub: s.hub }, bot: BOT, ...run });
    const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<Result> }> } };
    const write = server.instance._registeredTools.computer_write;
    assert.ok(write, `${what} is offered computer_write`);
    for (const append of [false, true]) {
      const refused = await write.handler({ computer: "laptop1", path: "/tmp/x", content: "data", append }, {});
      assert.equal(refused.isError, true, what);
      assert.match(textOf(refused), /needs the operate profile and this run's is observe \(an unattended run is always observe\)/, what);
    }
    assert.equal(s.runner.of("exec").length, 0, `${what}: the fake runner received no exec`);
    assert.equal(s.recorded().length, 0, `${what}: a refused call is not recorded`);
  }
  const observe = await setup(t, { grants: { x: "observe" } });
  const refused = await observe.as("x")("computer_write", { computer: "laptop1", path: "/tmp/x", content: "data" });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /the owner's grant is observe/);
  assert.equal(observe.runner.of("exec").length, 0);
  assert.equal(observe.recorded().length, 0);
});

test("a write sends its content as stdin and records its byte count and never the content", async (t) => {
  const s = await setup(t);
  const content = "secret-é-content";
  const writing = s.as("x")("computer_write", { computer: "laptop1", path: "/srv/notes.txt", content, append: true });
  const jobId = await s.runner.nextJob();
  const sent = s.runner.of("exec")[0];
  assert.equal(sent?.profile, "operate");
  assert.deepEqual(sent?.argv, ["sh", "-c", APPEND_SCRIPT, "sh", "/srv/notes.txt"]);
  assert.equal(Buffer.from(sent?.stdin ?? "", "base64").toString(), content);
  await s.runner.post([FakeRunner.exit(jobId, { durationMs: 12 })]);
  assert.equal(textOf(await writing), `Appended ${Buffer.byteLength(content)} bytes to "/srv/notes.txt".`);
  const [event] = s.recorded();
  assert.equal(event?.tool, "write");
  assert.equal(event?.stdinBytes, Buffer.byteLength(content));
  assert.equal(event?.exitCode, 0);
  assert.ok(!fs.readFileSync(s.log, "utf8").includes("secret"), "the content is nowhere in the event log");
  assert.ok(!JSON.stringify(event).includes("secret"));
});

test("a write of more than 1 MiB is refused before anything is sent, and exactly 1 MiB goes", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  const over = await call("computer_write", { computer: "laptop1", path: "/tmp/f", content: "a".repeat(WRITE_MAX_BYTES + 1) });
  assert.equal(over.isError, true);
  assert.match(textOf(over), /at most 1048576/);
  const inBytes = await call("computer_write", { computer: "laptop1", path: "/tmp/f", content: "é".repeat(WRITE_MAX_BYTES / 2 + 1) });
  assert.equal(inBytes.isError, true, "the cap counts bytes, not characters");
  assert.equal(s.runner.of("exec").length, 0);
  const exact = call("computer_write", { computer: "laptop1", path: "/tmp/f", content: "a".repeat(WRITE_MAX_BYTES) });
  const jobId = await s.runner.nextJob();
  assert.equal(Buffer.from(s.runner.of("exec")[0]?.stdin ?? "", "base64").length, WRITE_MAX_BYTES);
  await s.runner.post([FakeRunner.exit(jobId)]);
  assert.equal((await exact).isError, undefined);
});

test("a runner that refuses a write (exit 126) is reported as it is", async (t) => {
  const s = await setup(t);
  const writing = s.as("x")("computer_write", { computer: "laptop1", path: "/etc/x", content: "y" });
  const jobId = await s.runner.nextJob();
  await s.runner.post([FakeRunner.output(jobId, "runner: not started: the operate profile is not enforced on this runner\n", "stderr"), FakeRunner.exit(jobId, { code: 126 })]);
  const result = await writing;
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Could not write "\/etc\/x": exit code 126/);
  assert.match(textOf(result), /the operate profile is not enforced/);
  assert.equal(s.recorded()[0]?.exitCode, 126);
});

test("a write on the real executor writes, appends and replaces", async (t) => {
  const s = await setup(t);
  const work = scratch("write");
  realExecutor(s.runner, work);
  const call = s.as("x");
  assert.equal((await call("computer_write", { computer: "laptop1", path: "f.txt", content: "one\n" })).isError, undefined);
  assert.equal((await call("computer_write", { computer: "laptop1", path: "f.txt", content: "two\n", append: true })).isError, undefined);
  assert.equal(fs.readFileSync(path.join(work, "f.txt"), "utf8"), "one\ntwo\n");
  assert.equal((await call("computer_write", { computer: "laptop1", path: "f.txt", content: "new\n" })).isError, undefined);
  assert.equal(fs.readFileSync(path.join(work, "f.txt"), "utf8"), "new\n");
  const missing = await call("computer_write", { computer: "laptop1", path: "no-dir/f.txt", content: "z" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /Could not write "no-dir\/f\.txt": exit code [12] /);
});

// --- Long jobs -------------------------------------------------------------------------------

const JOB_ID = /Started job ([0-9a-f-]{36}) on/;

test("computer_start returns a job id before the job ends, and sends the long timeout and the runner's cap", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  const started = await call("computer_start", { computer: "laptop1", argv: ["make", "all"], cwd: "/work" });
  assert.equal(started.isError, undefined);
  const jobId = JOB_ID.exec(textOf(started))?.[1] as string;
  assert.ok(jobId);
  await s.runner.nextJob();
  const exec = s.runner.of("exec")[0];
  assert.equal(exec?.jobId, jobId);
  assert.equal(exec?.timeoutMs, 3600 * 1000, "the default is an hour");
  assert.equal(exec?.outputCapBytes, 16 * 1024 * 1024);
  assert.equal(exec?.cwd, "/work");

  const longer = await call("computer_start", { computer: "laptop1", argv: ["sleep", "1"], timeoutSec: 6 * 3600 });
  assert.equal(longer.isError, undefined);
  await s.runner.nextJob(2);
  assert.equal(s.runner.of("exec")[1]?.timeoutMs, 6 * 3600 * 1000);
  await assert.rejects(call("computer_start", { computer: "laptop1", argv: ["sleep", "1"], timeoutSec: 6 * 3600 + 1 }));
});

test("computer_status shows a running job's tail, and its end; computer_cancel stops it with stoppedBy cancel", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  const jobId = JOB_ID.exec(textOf(await call("computer_start", { computer: "laptop1", argv: ["make"] })))?.[1] as string;
  await s.runner.nextJob();
  await s.runner.post([FakeRunner.output(jobId, "step 1\nstep 2\n"), FakeRunner.output(jobId, "warning\n", "stderr")]);
  const running = textOf(await call("computer_status", { jobId }));
  assert.match(running, new RegExp(`^job ${jobId}: running \\| \\d+ ms so far\n`));
  assert.ok(running.includes("stdout (14 bytes):\nstep 1\nstep 2\n"), running);
  assert.ok(running.includes("stderr (8 bytes):\nwarning\n"), running);

  const cancelled = await call("computer_cancel", { jobId });
  assert.equal(cancelled.isError, undefined);
  await s.runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
  assert.match(textOf(await call("computer_status", { jobId })), /running \(cancel requested\)/);
  await s.runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "cancel", durationMs: 4321 })]);
  const ended = textOf(await call("computer_status", { jobId }));
  assert.match(ended, /^job [0-9a-f-]+: ended \| signal SIGTERM \| stopped by: cancel \| output truncated: no \| 4321 ms\n/);
  assert.match(textOf(await call("computer_cancel", { jobId })), /already ended/);
});

test("a job's timeout shows as stopped by timeout", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  const jobId = JOB_ID.exec(textOf(await call("computer_start", { computer: "laptop1", argv: ["sleep", "100"], timeoutSec: 5 })))?.[1] as string;
  await s.runner.nextJob();
  assert.equal(s.runner.of("exec")[0]?.timeoutMs, 5000);
  await s.runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "timeout", durationMs: 5003 })]);
  assert.match(textOf(await call("computer_status", { jobId })), /ended \| signal SIGTERM \| stopped by: timeout/);
});

test("a bot's fifth live long job is refused and not sent, and writes no record", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  for (let i = 0; i < 4; i++) assert.equal((await call("computer_start", { computer: "laptop1", argv: ["sleep", "100"] })).isError, undefined);
  await s.runner.nextJob(4);
  const records = s.recorded().length;
  const fifth = await call("computer_start", { computer: "laptop1", argv: ["sleep", "100"] });
  assert.equal(fifth.isError, true);
  assert.match(textOf(fifth), /at most 4 long jobs/);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.runner.of("exec").length, 4);
  assert.equal(s.recorded().length, records, "a refused start is not recorded");
});

test("another bot's status and cancel on a job id it does not own are refused, and the job keeps running", async (t) => {
  const s = await setup(t, { grants: { x: "operate", y: "operate" } });
  const x = s.as("x");
  const y = s.as("y");
  const jobId = JOB_ID.exec(textOf(await x("computer_start", { computer: "laptop1", argv: ["sleep", "100"] })))?.[1] as string;
  await s.runner.nextJob();
  const status = await y("computer_status", { jobId });
  const cancel = await y("computer_cancel", { jobId });
  assert.equal(status.isError, true);
  assert.equal(cancel.isError, true);
  assert.equal(textOf(status), textOf(cancel), "an id that is another bot's reads as one nobody has");
  assert.match(textOf(await y("computer_status", { jobId: "no-such-job" })), /No such job/);
  assert.equal(s.runner.of("cancel").length, 0, "no cancel reached the runner");
  assert.match(textOf(await x("computer_status", { jobId })), /running \|/);
  assert.doesNotMatch(textOf(await x("computer_status", { jobId })), /cancel requested/);
});

test("a job outlives the run that started it: a later run of the same bot reads its end, and the first run's stop did not cancel it", async (t) => {
  const s = await setup(t);
  const firstRun = new AbortController();
  const jobId = JOB_ID.exec(textOf(await s.as("x", { signal: firstRun.signal })("computer_start", { computer: "laptop1", argv: ["make"] })))?.[1] as string;
  await s.runner.nextJob();
  firstRun.abort();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.runner.of("cancel").length, 0, "the run's stop sent no cancel");
  await s.runner.post([FakeRunner.output(jobId, "done building\n"), FakeRunner.exit(jobId, { durationMs: 7000 })]);
  const later = await s.as("x")("computer_status", { jobId });
  assert.match(textOf(later), /ended \| exit code 0 \| stopped by: nothing/);
  assert.ok(textOf(later).includes("done building"));
});

test("an unattended run may start a job under observe only", async (t) => {
  const s = await setup(t);
  assert.equal((await s.as("x", { unattended: true })("computer_start", { computer: "laptop1", argv: ["uptime"] })).isError, undefined);
  await s.runner.nextJob();
  assert.equal(s.runner.of("exec")[0]?.profile, "observe");
});

test("a grant withdrawn stops status from reading the job's output, but not cancel", async (t) => {
  const s = await setup(t);
  const call = s.as("x");
  const jobId = JOB_ID.exec(textOf(await call("computer_start", { computer: "laptop1", argv: ["make"] })))?.[1] as string;
  await s.runner.nextJob();
  s.access.record({ botId: "x", computerId: "laptop1", computerName: "laptop1", profile: "none" });
  const status = await call("computer_status", { jobId });
  assert.equal(status.isError, true);
  assert.match(textOf(status), /no computer grant/);
  assert.equal((await call("computer_cancel", { jobId })).isError, undefined);
  await s.runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
  assert.equal((await call("computer_start", { computer: "laptop1", argv: ["make"] })).isError, true);
});

test("a start for a computer that is not connected fails at once and is recorded as offline", async (t) => {
  const s = await setup(t);
  s.runner.drop();
  for (let i = 0; i < 200 && s.hub.online("laptop1"); i++) await new Promise((r) => setTimeout(r, 5));
  const result = await s.as("x")("computer_start", { computer: "laptop1", argv: ["make"] });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /offline/);
  assert.deepEqual(s.recorded().map((e) => [e.tool, e.error, e.jobId, e.started]), [["job", "offline", undefined, undefined]]);
});

// --- Records -----------------------------------------------------------------------------------

test("every read, write and finished job writes one record, a job also one when it starts, and none holds content or output", async (t) => {
  const s = await setup(t);
  const call = s.as("x");

  const reading = call("computer_read", { computer: "laptop1", path: "/srv/a.txt" });
  const readId = await s.runner.nextJob(1);
  await s.runner.post([FakeRunner.output(readId, "11\nREAD-SECRET"), FakeRunner.exit(readId, { durationMs: 3 })]);
  await reading;

  const writing = call("computer_write", { computer: "laptop1", path: "/srv/b.txt", content: "WRITE-SECRET" });
  const writeId = await s.runner.nextJob(2);
  await s.runner.post([FakeRunner.exit(writeId, { durationMs: 4 })]);
  await writing;

  const jobId = JOB_ID.exec(textOf(await call("computer_start", { computer: "laptop1", argv: ["make", "all"], cwd: "/work" })))?.[1] as string;
  await s.runner.nextJob(3);
  assert.deepEqual(
    s.recorded().map((e) => [e.tool, e.started ?? false]),
    [["read", false], ["write", false], ["job", true]],
    "the job's start record is there before it ends",
  );
  await s.runner.post([FakeRunner.output(jobId, "JOB-SECRET-OUT"), FakeRunner.output(jobId, "JOB-ERR", "stderr"), FakeRunner.exit(jobId, { code: 2, durationMs: 9000 })]);

  const records = s.recorded();
  assert.deepEqual(
    records.map((e) => [e.tool, e.started ?? false]),
    [["read", false], ["write", false], ["job", true], ["job", false]],
  );
  const [read, write, begun, finished] = records;
  assert.deepEqual([read?.exitCode, read?.stdoutBytes, read?.stdinBytes], [0, 14, undefined]);
  assert.deepEqual([write?.exitCode, write?.stdinBytes, write?.stdoutBytes], [0, 12, 0]);
  assert.equal(begun?.jobId, jobId);
  assert.deepEqual([begun?.exitCode, begun?.signal, begun?.error, begun?.stoppedBy, begun?.durationMs], [null, null, null, null, 0]);
  assert.deepEqual(begun?.argv, ["make", "all"]);
  assert.equal(begun?.cwd, "/work");
  assert.equal(finished?.jobId, jobId);
  assert.deepEqual([finished?.exitCode, finished?.durationMs, finished?.stdoutBytes, finished?.stderrBytes, finished?.argv], [2, 9000, 14, 7, ["make", "all"]]);
  for (const record of records) {
    assert.equal(record.botId, "x");
    assert.equal(record.runId, "k4m9xq");
    assert.equal(record.profile, "operate");
  }
  const log = fs.readFileSync(s.log, "utf8");
  for (const secret of ["READ-SECRET", "WRITE-SECRET", "JOB-SECRET-OUT", "JOB-ERR"]) assert.ok(!log.includes(secret), `${secret} is not in the event log`);
});

test("a job that ends because the hub closes (a restart) has its start record and an end record with error closed", async (t) => {
  const s = await setup(t);
  const jobId = JOB_ID.exec(textOf(await s.as("x")("computer_start", { computer: "laptop1", argv: ["make"] })))?.[1] as string;
  await s.runner.nextJob();
  s.hub.close();
  const records = s.recorded();
  assert.deepEqual(records.map((e) => [e.jobId, e.started ?? false, e.error]), [[jobId, true, null], [jobId, false, "closed"]]);
});

test("withdrawing the grant cancels a started job, and its end is recorded once with stoppedBy cancel", async (t) => {
  const s = await setup(t);
  cancelJobsOnReducedAccess(s.access, s.hub);
  const call = s.as("x");
  const jobId = JOB_ID.exec(textOf(await call("computer_start", { computer: "laptop1", argv: ["make"] })))?.[1] as string;
  await s.runner.nextJob();
  s.access.record({ botId: "x", computerId: "laptop1", computerName: "laptop1", profile: "none" });
  await s.runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
  await s.runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "cancel", durationMs: 77 })]);
  const ends = s.recorded().filter((r) => r.tool === "job" && r.jobId === jobId && !r.started);
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.stoppedBy, "cancel");
});
