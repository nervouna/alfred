// computer_list and computer_exec over a real job hub and a fake runner on a socket: no model is called and no process
// runs. The fake runner receives the `exec` the hub sends, so what a test checks about the profile is what a runner sees.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { TestContext } from "node:test";

import { z } from "zod";

import { appOutbound } from "../channels.ts";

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
const { EventLog } = await import("../events.ts");
const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { COMPUTER_EXEC_TOOL_NAMES, RETURNED_TAIL_BYTES, computerExecToolDefinitions, jobProfile, recordedCommand } = await import("./computer-exec-tools.ts");
const { checkSubagentTool } = await import("./subagents.ts");
import type { HubOptions } from "../computers/hub.ts";

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
}
const textOf = (r: Result) => r.content.map((c) => c.text).join("\n");

let stacks = 0;

/** A hub on a socket with a fake runner connected as the computer "laptop1", a grant store on a temp log, and the tools of one bot. */
async function setup(t: TestContext, opts: { hub?: HubOptions; profile?: "observe" | "operate" | "none"; unattended?: boolean; cancelGraceMs?: number; connect?: boolean } = {}) {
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
  if (opts.connect !== false) {
    assert.equal(await runner.connect(), 200);
    await runner.waitFor((m) => m.type === "hello", "the greeting");
  }
  const events = new EventLog(path.join(tmp, `events-${n}.jsonl`));
  const access = new ComputerAccess({ events });
  if (opts.profile !== "none") access.record({ botId: "x", computerId: "laptop1", computerName: "laptop1", profile: opts.profile ?? "operate" });
  const tools = computerExecToolDefinitions({ access, hub, botId: "x", unattended: opts.unattended ?? false, runId: "k4m9xq", cancelGraceMs: opts.cancelGraceMs });
  const call = async (name: string, input: Record<string, unknown>, extra: { signal?: AbortSignal } = {}) => {
    const def = tools.find((tool) => tool.name === name);
    assert.ok(def, name);
    return (await def.handler(z.object(def.inputSchema).parse(input) as never, extra)) as Result;
  };
  const recorded = () => events.readSince(0).flatMap((e) => (e.type === "computer.exec" ? [e.data] : []));
  return { hub, runner, access, call, recorded, tools };
}

test("the tools are named as the handler offers them", () => {
  assert.deepEqual(COMPUTER_EXEC_TOOL_NAMES, ["list", "exec", "read", "write", "start", "status", "cancel", "browse"].map((n) => `mcp__alfred__computer_${n}`));
});

test("the profile sent is the grant's, and observe in every unattended run", () => {
  assert.equal(jobProfile({ profile: "operate" }, false), "operate");
  assert.equal(jobProfile({ profile: "observe" }, false), "observe");
  assert.equal(jobProfile({ profile: "operate" }, true), "observe");
  assert.equal(jobProfile({ profile: "observe" }, true), "observe");
});

test("computer_list names the granted computers with the profile of this run and whether each is connected", async (t) => {
  const attended = await setup(t);
  assert.match(textOf(await attended.call("computer_list", {})), /^1 computer:\n- "laptop1" \(laptop1\): operate, connected now$/);
  const unattended = await setup(t, { unattended: true, connect: false });
  assert.match(textOf(await unattended.call("computer_list", {})), /^1 computer:\n- "laptop1" \(laptop1\): observe, not connected now$/);
});

test("a call sends the profile of the grant, lowered to observe in an unattended run, as the runner receives it", async (t) => {
  for (const [unattended, profile, sent] of [
    [false, "operate", "operate"],
    [false, "observe", "observe"],
    [true, "operate", "observe"],
    [true, "observe", "observe"],
  ] as const) {
    const s = await setup(t, { unattended, profile });
    const running = s.call("computer_exec", { computer: "laptop1", argv: ["uname"] });
    const jobId = await s.runner.nextJob();
    assert.equal(s.runner.of("exec")[0]?.profile, sent, `${unattended ? "unattended" : "attended"} ${profile}`);
    assert.equal((await s.runner.post([FakeRunner.exit(jobId)])).status, 200);
    assert.match(textOf(await running), /^exit code 0 \| stopped by: nothing/);
    assert.equal(s.recorded()[0]?.profile, sent);
  }
});

test("the runs the agent is offered the tools in carry the lowering: an attended run sends operate, a task run and a revision run send observe", async (t) => {
  prepareWorkspace();
  const kinds = { "an attended chat": {}, "a task run": { task: { budgetUsd: 1 } }, "a revision run": { revision: { budgetUsd: 1 } } } as const;
  for (const [what, run] of Object.entries(kinds)) {
    const s = await setup(t);
    const options = agentOptions({ out: appOutbound(), model: "sonnet", computerAccess: { access: s.access, hub: s.hub }, bot: bot("x"), ...run });
    const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } };
    assert.deepEqual(Object.keys(server.instance._registeredTools).filter((name) => name.startsWith("computer_")), ["list", "exec", "read", "write", "start", "status", "cancel", "browse"].map((n) => `computer_${n}`), what);
    for (const name of COMPUTER_EXEC_TOOL_NAMES) assert.ok(options.allowedTools?.includes(name), `${what} may call ${name}`);
    assert.match(String(options.systemPrompt), /^# Computers$/m, what);
    const running = server.instance._registeredTools.computer_exec?.handler({ computer: "laptop1", argv: ["id"] }, {});
    const jobId = await s.runner.nextJob();
    assert.equal(s.runner.of("exec")[0]?.profile, Object.keys(run).length === 0 ? "operate" : "observe", what);
    await s.runner.post([FakeRunner.exit(jobId)]);
    await running;
  }
});

function bot(id: string) {
  return { id, name: "X", description: "d", instructions: "i", model: "haiku" as const, runBudgetUsd: 1, tools: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
}

test("a bot with no grant is offered neither tool, a direct call is refused and a subagent's call is denied", async (t) => {
  prepareWorkspace();
  const s = await setup(t, { profile: "none" });
  const options = agentOptions({ out: appOutbound(), model: "sonnet", computerAccess: { access: s.access, hub: s.hub }, bot: bot("x") });
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, unknown> } };
  assert.deepEqual(Object.keys(server.instance._registeredTools).filter((name) => name.startsWith("computer_")), []);
  assert.ok(!options.allowedTools?.some((name) => name.startsWith("mcp__alfred__computer_")));
  assert.doesNotMatch(String(options.systemPrompt), /^# Computers$/m);
  // Another bot's grant does not make the tools Alfred's own or this bot's.
  s.access.record({ botId: "y", computerId: "laptop1", computerName: "laptop1", profile: "operate" });
  const again = agentOptions({ out: appOutbound(), model: "sonnet", computerAccess: { access: s.access, hub: s.hub }, bot: bot("x") });
  assert.ok(!Object.keys((again.mcpServers?.alfred as unknown as { instance: { _registeredTools: object } }).instance._registeredTools).includes("computer_exec"));

  // Built anyway, the tool still refuses at the call.
  const refused = await s.call("computer_exec", { computer: "laptop1", argv: ["id"] });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /no computer grant/);
  assert.equal(s.runner.of("exec").length, 0, "nothing reached the runner");
  assert.equal(s.recorded().length, 0);
  const listed = await s.call("computer_list", {});
  assert.equal(listed.isError, true);

  for (const name of COMPUTER_EXEC_TOOL_NAMES) assert.match(checkSubagentTool(name) ?? "", /Subagents may not use the owner's computers/, name);
});

test("a grant withdrawn mid-run fails the next call without reaching the runner", async (t) => {
  const s = await setup(t);
  const first = s.call("computer_exec", { computer: "laptop1", argv: ["true"] });
  await s.runner.post([FakeRunner.exit(await s.runner.nextJob())]);
  assert.equal((await first).isError, undefined);

  s.access.record({ botId: "x", computerId: "laptop1", computerName: "laptop1", profile: "none" });
  const second = await s.call("computer_exec", { computer: "laptop1", argv: ["true"] });
  assert.equal(second.isError, true);
  assert.match(textOf(second), /no computer grant/);
  assert.equal(s.runner.of("exec").length, 1, "only the first call reached the runner");

  // A grant that is lowered or raised is read at the next call too.
  s.access.record({ botId: "x", computerId: "laptop1", computerName: "laptop1", profile: "observe" });
  const third = s.call("computer_exec", { computer: "laptop1", argv: ["true"] });
  await s.runner.nextJob(2);
  assert.equal(s.runner.of("exec")[1]?.profile, "observe");
  await s.runner.post([FakeRunner.exit(s.runner.of("exec")[1]?.jobId ?? "")]);
  await third;
});

test("a computer's name or id picks it; an unknown name is refused and nothing is sent", async (t) => {
  const s = await setup(t);
  const unknown = await s.call("computer_exec", { computer: "other", argv: ["true"] });
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /no such computer/);
  assert.equal(s.runner.of("exec").length, 0);
});

test("a computer that is not connected fails at once, queues nothing and is recorded as offline", async (t) => {
  const s = await setup(t, { connect: false });
  const started = Date.now();
  const result = await s.call("computer_exec", { computer: "laptop1", argv: ["true"] });
  assert.ok(Date.now() - started < 500, "no waiting");
  assert.equal(result.isError, true);
  assert.match(textOf(result), /offline/);
  const [event] = s.recorded();
  assert.equal(event?.error, "offline");
  assert.equal(event?.exitCode, null);
  // Nothing was queued: the computer connecting afterwards is sent nothing.
  assert.equal(await s.runner.connect(), 200);
  await s.runner.waitFor((m) => m.type === "hello", "the greeting");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.runner.of("exec").length, 0);
});

test("the run's stop cancels the job, and its result says it was cancelled", async (t) => {
  const s = await setup(t);
  const stop = new AbortController();
  const running = s.call("computer_exec", { computer: "laptop1", argv: ["sleep", "100"] }, { signal: stop.signal });
  const jobId = await s.runner.nextJob();
  stop.abort();
  await s.runner.waitFor((m) => m.type === "cancel" && m.jobId === jobId, "the cancel");
  await s.runner.post([FakeRunner.exit(jobId, { code: null, signal: "SIGTERM", stoppedBy: "cancel" })]);
  const result = await running;
  assert.match(textOf(result), /^signal SIGTERM \| stopped by: cancel/);
  assert.equal(s.recorded()[0]?.stoppedBy, "cancel");
});

test("a runner that never sends an exit does not hold the call past the job's timeout plus the grace", async (t) => {
  const s = await setup(t, { hub: { cancelGraceMs: 50 }, cancelGraceMs: 50 });
  const started = Date.now();
  const result = await s.call("computer_exec", { computer: "laptop1", argv: ["sleep", "100"], timeoutSec: 1 });
  const took = Date.now() - started;
  assert.equal(result.isError, true);
  assert.match(textOf(result), /no-exit/);
  assert.ok(took >= 1000 && took < 3000, `the call took ${took} ms`);
  assert.equal(s.recorded()[0]?.error, "no-exit");
  const [exec] = s.runner.of("exec");
  assert.equal(exec?.timeoutMs, 1000);
  assert.equal(exec?.outputCapBytes, 1024 * 1024);
  assert.equal(s.runner.of("cancel").length, 1, "the runner was told to cancel");
});

test("a call sends the default timeout, and a timeout over 30 minutes is refused by the tool's schema", async (t) => {
  const s = await setup(t);
  const running = s.call("computer_exec", { computer: "laptop1", argv: ["true"], cwd: "/srv" });
  const jobId = await s.runner.nextJob();
  assert.equal(s.runner.of("exec")[0]?.timeoutMs, 120_000);
  assert.equal(s.runner.of("exec")[0]?.cwd, "/srv");
  await s.runner.post([FakeRunner.exit(jobId)]);
  await running;
  await assert.rejects(s.call("computer_exec", { computer: "laptop1", argv: ["true"], timeoutSec: 1801 }));
  assert.equal(z.object(s.tools[1]?.inputSchema ?? {}).safeParse({ computer: "a", argv: ["x"], timeoutSec: 1800 }).success, true);
});

test("the description of computer_exec tells the agent what a Mac does and how to list the operations it offers on itself", async (t) => {
  const s = await setup(t);
  const description = (s.tools[1] as unknown as { description: string }).description;
  assert.ok(description.includes('A Mac runs commands in a Linux container, and ["@host"] lists the read-only operations it offers on itself.'), description);
});

test("output is returned as its last 32 KiB per stream, with a note of what was cut", async (t) => {
  const s = await setup(t);
  const running = s.call("computer_exec", { computer: "laptop1", argv: ["cat", "big"] });
  const jobId = await s.runner.nextJob();
  const out = Buffer.concat([Buffer.alloc(100_000 - RETURNED_TAIL_BYTES, "a"), Buffer.alloc(RETURNED_TAIL_BYTES, "z")]);
  await s.runner.post([FakeRunner.output(jobId, out), FakeRunner.output(jobId, "small err", "stderr"), FakeRunner.exit(jobId, { truncated: true })]);
  const text = textOf(await running);
  assert.match(text, /output truncated: yes/);
  assert.ok(text.includes(`stdout (the last ${RETURNED_TAIL_BYTES} of 100000 bytes; the first ${100_000 - RETURNED_TAIL_BYTES} bytes are cut):\n${"z".repeat(RETURNED_TAIL_BYTES)}`));
  assert.ok(!/a{10}/.test(text), "none of the cut part is returned");
  assert.ok(text.includes("stderr (9 bytes):\nsmall err"));
  assert.ok(text.length < RETURNED_TAIL_BYTES + 1000);
});

test("the recorded event carries byte counts and never the output", async (t) => {
  const s = await setup(t);
  const running = s.call("computer_exec", { computer: "laptop1", argv: ["sh", "-c", "x"], cwd: "/work" });
  const jobId = await s.runner.nextJob();
  await s.runner.post([FakeRunner.output(jobId, "SECRET-OUT"), FakeRunner.output(jobId, "oops", "stderr"), FakeRunner.exit(jobId, { code: 3, durationMs: 77 })]);
  await running;
  const events = fs.readFileSync(path.join(tmp, `events-${stacks - 1}.jsonl`), "utf8");
  assert.ok(!events.includes("SECRET-OUT") && !events.includes("oops"), "no output in the log");
  const [event] = s.recorded();
  assert.deepEqual(event, {
    botId: "x",
    computerId: "laptop1",
    computerName: "laptop1",
    runId: "k4m9xq",
    argv: ["sh", "-c", "x"],
    cwd: "/work",
    cut: false,
    profile: "operate",
    exitCode: 3,
    signal: null,
    error: null,
    stoppedBy: null,
    durationMs: 77,
    stdoutBytes: 10,
    stderrBytes: 4,
    tool: "exec",
  });
});

test("a 100 KiB argv is recorded cut within the cap, with the flag", async (t) => {
  const s = await setup(t);
  const huge = "é".repeat(2500);
  const argv = ["echo", ...Array.from({ length: 21 }, () => huge), "tail"];
  assert.ok(argv.reduce((sum, a) => sum + Buffer.byteLength(a), 0) > 100 * 1024);
  const running = s.call("computer_exec", { computer: "laptop1", argv, cwd: "/work" });
  const jobId = await s.runner.nextJob();
  assert.deepEqual(s.runner.of("exec")[0]?.argv, argv, "the runner got the whole command");
  await s.runner.post([FakeRunner.exit(jobId)]);
  await running;
  const [event] = s.recorded();
  assert.equal(event?.cut, true);
  const size = Buffer.byteLength(event?.cwd ?? "") + (event?.argv ?? []).reduce((sum, a) => sum + Buffer.byteLength(a), 0);
  assert.ok(size <= 4096, `recorded ${size} bytes`);
  assert.equal(event?.argv[0], "echo");
  assert.ok(!event?.argv.includes("tail"));
  assert.ok((event?.argv[1] ?? "").startsWith("é") && !(event?.argv[1] ?? "").includes("�"), "cut on a whole character");
});

test("recordedCommand keeps a command within the cap whole and cuts a longer one", () => {
  assert.deepEqual(recordedCommand(["ls", "-l"], "/tmp"), { argv: ["ls", "-l"], cwd: "/tmp", cut: false });
  assert.deepEqual(recordedCommand(["a".repeat(4096)], undefined), { argv: ["a".repeat(4096)], cut: false });
  const over = recordedCommand(["a".repeat(4097)], undefined);
  assert.equal(over.cut, true);
  assert.equal(over.argv[0]?.length, 4096);
  const many = recordedCommand(Array.from({ length: 2000 }, () => "word"), "/x");
  assert.equal(many.cut, true);
  assert.ok(many.argv.length < 2000);
});

test("the SDK registers the same command and browser operations with the same grants, results and records", async (t) => {
  const { createSdkMcpServer } = await import("@anthropic-ai/claude-agent-sdk");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { computerCalls } = await import("../computers/calls.ts");
  const { execOperation } = await import("../computers/exec.ts");
  const { browseOperation, BROWSE_LAUNCHER } = await import("../computers/browse.ts");
  const browseTool = await import("./computer-browse-tool.ts");
  assert.equal(browseTool.BROWSE_LAUNCHER, BROWSE_LAUNCHER);

  const s = await setup(t, { unattended: true });
  const calls = computerCalls({ access: s.access, hub: s.hub, botId: "x", runId: "k4m9xq", unattended: true });
  const exec = execOperation(calls, true);
  const browse = browseOperation(calls);
  const { instance } = createSdkMcpServer({ name: "alfred", tools: s.tools });
  const client = new Client({ name: "test", version: "1" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await instance.close();
  });
  await instance.connect(serverSide);
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => `mcp__alfred__${tool.name}`), COMPUTER_EXEC_TOOL_NAMES);

  const command = { computer: "laptop1", argv: ["id"] };
  const page = { computer: "laptop1", url: "http://127.0.0.1/", screenshot: "viewport" } as const;
  const cases = [
    {
      operation: exec, input: command, invalid: { ...command, timeoutSec: 1801 },
      run: () => exec.handler(command, {}), output: "ok",
    },
    {
      operation: browse, input: page, invalid: { ...page, deadlineSec: 91 },
      run: () => browse.handler(page, {}),
      output: JSON.stringify({
        url: page.url, status: 200, title: "Test", text: "ok", textCut: false, elements: [],
        elementsCut: false, steps: [], refused: [], timedOut: false, screenshot: "/9j/",
      }),
    },
  ];
  let jobs = 0;
  for (const { operation, input, invalid, run, output } of cases) {
    const { name, inputSchema, description } = operation;
    assert.equal(s.tools.find((tool) => tool.name === name)?.inputSchema, inputSchema);
    assert.equal(tools.find((tool) => tool.name === name)?.description, description);
    assert.equal(z.object(inputSchema).safeParse(invalid).success, false);
    assert.equal((await client.callTool({ name, arguments: invalid })).isError, true);
    const direct = run();
    const registered = client.callTool({ name, arguments: input });
    const first = await s.runner.nextJob(++jobs);
    const second = await s.runner.nextJob(++jobs);
    const replies = [first, second].flatMap((id) => [FakeRunner.output(id, output), FakeRunner.exit(id)]);
    assert.equal((await s.runner.post(replies)).status, 200);
    const result = await registered;
    assert.equal(result.isError, undefined);
    assert.deepEqual(result, await direct);
    assert.equal(result.content.length, name === "computer_browse" ? 2 : 1);
    const records = s.recorded();
    assert.equal(records.length, jobs);
    assert.equal(records.at(-1)?.profile, "observe");
    assert.deepEqual(records.at(-1), records.at(-2));
  }

  assert.ok(s.access.record({ botId: "x", computerId: "laptop1", computerName: "laptop1", profile: "none" }));
  for (const { operation, input, run } of cases) {
    const denied = await client.callTool({ name: operation.name, arguments: input });
    assert.equal(denied.isError, true);
    assert.deepEqual(denied, await run());
  }
  assert.equal(s.runner.of("exec").length, 4);
  assert.equal(s.recorded().length, 4);
});
