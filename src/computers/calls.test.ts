import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "alf-"));
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = join(root, "workspace");
after(() => rmSync(root, { recursive: true, force: true }));

test("a fresh job bridge writes and records through the hub without either model runtime", async t => {
  const runtimes = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
  const blocked: string[] = [];
  const loaded: string[] = [];
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name.startsWith("@anthropic-ai/claude-agent-sdk") || name.startsWith("@earendil-works/") || /^(pi-|chord-1-7)/.test(name)) {
        blocked.push(name);
        throw new Error("Blocked runtime: " + name);
      }
      return next(name, context);
    },
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  for (const name of runtimes) await assert.rejects(import(name), { message: "Blocked runtime: " + name });

  const { computerCalls, jobProfile, writeArgv } = await import("./calls.ts");
  assert.ok(loaded.includes(new URL("./calls.ts", import.meta.url).href));
  const { startApi } = await import("../api/server.ts");
  const { EventLog } = await import("../events.ts");
  const { ComputerAccess } = await import("./access.ts");
  const { FakeRunner } = await import("./fake-runner.ts");
  const { JobHub } = await import("./hub.ts");
  const events = new EventLog(join(root, "events.jsonl"));
  const access = new ComputerAccess({ events });
  const hub = new JobHub();
  const socket = join(root, "api.sock");
  const close = await startApi({
    socket, events, computers: hub,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
  });
  const approved = { botId: "alfred", computerId: "scratch", computerName: "Test", profile: "operate" } as const;
  const runner = new FakeRunner({ socket, deviceId: approved.computerId });
  t.after(async () => {
    runner.drop();
    hub.close();
    await close();
  });
  assert.equal(await runner.connect(), 200);
  await runner.waitFor(message => message.type === "hello", "the greeting");

  const run = new AbortController();
  const runId = "k4m9xq";
  const calls = computerCalls({ access, hub, botId: approved.botId, runId, unattended: false, signal: run.signal });
  access.record({ ...approved, botId: "other" });
  assert.ok("refusal" in calls.grantFor(approved.computerId));
  access.record(approved);
  access.record({ ...approved, computerId: "offline" });
  const ambiguous = calls.grantFor(approved.computerName);
  assert.ok("refusal" in ambiguous);
  assert.match(ambiguous.refusal, /more than one/);
  const found = calls.grantFor(approved.computerId);
  assert.ok("grant" in found);
  assert.deepEqual(found.grant, approved);
  const profile = jobProfile(found.grant, false);
  assert.equal(profile, "operate");
  assert.equal(jobProfile(found.grant, true), "observe");

  const path = "notes/test file.md";
  const stdin = Buffer.from("first line\n第二行");
  const argv = ["sh", "-c", 'cat > "$1"', "sh", path];
  const write = (signal: AbortSignal) =>
    calls.runJob(found.grant, profile, "write", { argv: writeArgv(path, false) }, 5000, { signal }, stdin);
  const pending = write(new AbortController().signal);
  const jobId = await runner.nextJob();
  assert.deepEqual(runner.of("exec"), [{
    type: "exec", jobId, argv, profile, stdin: stdin.toString("base64"), timeoutMs: 5000, outputCapBytes: 1024 * 1024,
  }]);
  assert.equal((await runner.post([FakeRunner.output(jobId, "ok"), FakeRunner.exit(jobId)])).status, 200);
  const done = await pending;
  assert.ok("result" in done);
  assert.equal(done.result.code, 0);
  const records = () => events.readSince(0).flatMap(event => event.type === "computer.exec" ? [event.data] : []);
  assert.deepEqual(records(), [{
    ...approved, computerName: approved.computerId, runId, argv, cut: false, tool: "write",
    exitCode: 0, signal: null, stoppedBy: null, error: null, durationMs: 5,
    stdinBytes: stdin.length, stdoutBytes: 2, stderrBytes: 0,
  }]);

  const offline = calls.grantFor("offline");
  assert.ok("grant" in offline);
  const refused = await calls.runJob(offline.grant, "observe", "exec", { argv: ["id"] }, 5000, {});
  assert.ok("failure" in refused);
  assert.match(refused.failure, /offline/);
  for (const stop of ["call", "run"]) {
    const call = new AbortController();
    if (stop === "call") call.abort();
    else run.abort();
    const cancelled = await write(call.signal);
    assert.ok("failure" in cancelled);
    assert.match(cancelled.failure, /aborted.*may or may not have run/);
  }
  access.record({ ...approved, profile: "none" });
  assert.ok("refusal" in calls.grantFor(approved.computerId));
  assert.equal(runner.of("exec").length, 1);
  assert.deepEqual(records().map(record => record.error), [null, "offline", "aborted", "aborted"]);
  assert.deepEqual(blocked, runtimes);
  for (const url of loaded) {
    assert.doesNotMatch(url, /src\/(agent\/(handler|tools|computer-exec-tools|computer-browse-tool)|home\/turn\/(index|pi|runtime))\.ts/);
  }
});

test("the SDK tools reuse the same job bridge and abort helpers", async () => {
  const bridge = await import("./calls.ts");
  const legacy = await import("../agent/computer-exec-tools.ts");
  assert.equal(legacy.computerCalls, bridge.computerCalls);
  assert.equal(legacy.jobProfile, bridge.jobProfile);
  assert.equal(legacy.writeArgv, bridge.writeArgv);
  assert.equal(legacy.recordedCommand, bridge.recordedCommand);
  const signals = await import("../agent/tool-signals.ts");
  const tools = await import("../agent/tools.ts");
  assert.equal(tools.anySignal, signals.anySignal);
  assert.equal(tools.callSignal, signals.callSignal);
});
