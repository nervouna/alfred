// Auto mode in shadow (#543): the options of every kind of run with ALFRED_AUTO_MODE off and on, the decisions log, the notice
// and the counts. No model is called; the tools are called through the options' own server, as the agent's calls would be.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import type { Options, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

import type { Question } from "../api/schema.ts";
import { appOutbound } from "../channels.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-auto-mode-")));
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
process.env.ALFRED_DEEPSEEK_API_KEY = "sk-deepseek-test";
delete process.env.ALFRED_AUTO_MODE;
delete process.env.ALFRED_AUTO_CLASSIFIER;
delete process.env.ALFRED_PROVIDER;
delete process.env.ALFRED_CHAT_PROVIDER;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.ALFRED_AUTO_MODE;
  delete process.env.ALFRED_AUTO_CLASSIFIER;
  delete process.env.ALFRED_PROVIDER;
  delete process.env.ALFRED_CHAT_PROVIDER;
});

const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { AGENT_SETTINGS, AUTO_MODE_FLOOR, SHADOW_SETTINGS, PROVIDERS, agentEnv, ensureProvider, stopProvider } = await import("./config.ts");
const { ShadowDecisions, SHADOW_TOOL_NAMES, appendDecisions, autoMode, checkAutoMode, classifierGroups, countDecisions, decisionLines, denialNotice, readDecisions } = await import("./auto-mode.ts");
const { log } = await import("../log.ts");
const { denyPermissionPrompts } = await import("./questions.ts");
const { ideasOptions } = await import("../ideas/generate.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { BotStore } = await import("../bots/store.ts");
const { ComputerAccess } = await import("../computers/access.ts");
const { EventLog } = await import("../events.ts");
const { RunRecorder } = await import("../runs.ts");

const FIVE = ["mcp__alfred__task_create", "mcp__alfred__task_update", "mcp__alfred__bot_propose", "mcp__alfred__bot_ask", "mcp__alfred__computer_access_propose"];
const UNCHECKED_VAR = "CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR";

let n = 0;
/** Everything Alfred's chat is offered the five tools with: a task store, a bot store, a computer connected now, bot_ask, an ask. */
function stores() {
  const dir = path.join(tmp, `s-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const tasks = new TaskStore({ file: path.join(dir, "tasks.json"), events });
  const bots = new BotStore({ file: path.join(dir, "bots.json"), events });
  const access = new ComputerAccess({ events });
  const hub = { connected: () => [{ id: "mac", name: "Mac" }] } as never;
  return { dir, events, tasks, bots, computerAccess: { access, hub } };
}

type Answer = { tap: string } | { write: string } | "cancel";
/** An ask that answers each card in turn, and keeps the cards it was shown. */
function owner(answers: Answer[]) {
  const asked: Question[] = [];
  const ask = async (questions: Question[]) => {
    const [q] = questions;
    if (q) asked.push(q);
    const answer = answers.shift() ?? "cancel";
    if (answer === "cancel" || !q) return { cancelled: true as const };
    return "tap" in answer ? { answers: { [q.question]: answer.tap }, via: "tap" as const } : { answers: { [q.question]: answer.write }, via: "typed" as const };
  };
  return { ask, asked };
}

const BOT = { id: "tax", name: "报税助手", description: "Helps with tax", instructions: "Answer only about tax.", model: "haiku" as const, runBudgetUsd: 0.5, tools: [] as string[], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };

/** The options of every kind of run, built the way the handler builds them. */
function everyKind(s: ReturnType<typeof stores>, ask = owner([]).ask) {
  const botAsk = async () => ({ kind: "refused" as const, reason: "x" });
  const shared = { out: appOutbound(), model: "sonnet" as const, tasks: s.tasks, bots: s.bots, computerAccess: s.computerAccess, botAsk };
  const recorder = new RunRecorder({ kind: "ask", title: "t", botId: BOT.id, parentRunId: "caller", askedBy: "alfred", events: s.events });
  return {
    chat: agentOptions({ ...shared, ask }),
    "bot chat": agentOptions({ ...shared, ask, bot: BOT }),
    task: agentOptions({ ...shared, task: { budgetUsd: 1 } }),
    revision: agentOptions({ ...shared, revision: { budgetUsd: 1 } }),
    asked: agentOptions({ ...shared, bot: BOT, asked: { budgetUsd: 1 }, run: recorder }),
    ideas: ideasOptions(new AbortController(), "requested"),
  };
}

/** Options as data: functions as a marker, the alfred server as its tools, so two builds of the same run compare equal. */
function normalized(options: Options): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(options, (key, value: unknown) => {
      if (typeof value === "function") return "[function]";
      // The setting itself is in the process's environment, which the agent's inherits; it is the only key that differs there.
      if (key === "abortController" || key === "ALFRED_AUTO_MODE") return undefined;
      // The environment by its names and a digest of its values, so a failure never prints what the machine holds.
      if (key === "env" && value && typeof value === "object") {
        const { ALFRED_AUTO_MODE: _mode, ALFRED_AUTO_CLASSIFIER: _groups, ...env } = value as Record<string, string>;
        return { names: Object.keys(env).sort(), digest: crypto.createHash("sha256").update(JSON.stringify(Object.entries(env).sort())).digest("hex") };
      }
      const server = value as { type?: string; name?: string; instance?: { _registeredTools: Record<string, { description?: string; _meta?: unknown }> } } | null;
      if (server && typeof server === "object" && server.type === "sdk" && server.instance) {
        return { type: "sdk", name: server.name, tools: Object.entries(server.instance._registeredTools).map(([name, t]) => ({ name, description: t.description, meta: t._meta ?? null })) };
      }
      return value;
    }),
  ) as Record<string, unknown>;
}

function withMode<T>(mode: string | undefined, build: () => T): T {
  if (mode === undefined) delete process.env.ALFRED_AUTO_MODE;
  else process.env.ALFRED_AUTO_MODE = mode;
  try {
    return build();
  } finally {
    delete process.env.ALFRED_AUTO_MODE;
  }
}

/** Calls one of Alfred's tools, as the agent of the query with these options would. */
async function callTool(options: Options, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } };
  const tool = server.instance._registeredTools[name];
  assert.ok(tool, name);
  const result = (await tool.handler(args, {})) as { content: { text: string }[]; isError?: boolean };
  return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError === true };
}

test("Invariant 1: with the setting off, every kind of run has today's options: dontAsk, AGENT_SETTINGS unchanged, the five tools listed, no auto mode variable", () => {
  prepareWorkspace();
  const s = stores();
  // AGENT_SETTINGS is main's, value for value; memory-scan.ts shares it.
  assert.deepEqual(AGENT_SETTINGS, {
    autoMemoryEnabled: false,
    disableBundledSkills: true,
    enabledPlugins: { "cc-plugin-plugin-authoring@builtin": false },
    disableSkillShellExecution: true,
    disableAllHooks: true,
  });
  const unset = withMode(undefined, () => everyKind(s));
  const off = withMode("off", () => everyKind(s));
  for (const [kind, options] of Object.entries(unset)) {
    assert.deepEqual(normalized(options), normalized(off[kind as keyof typeof off]), `${kind}: unset and off differ`);
    if (kind === "ideas") continue;
    assert.equal(options.permissionMode, "dontAsk", kind);
    assert.equal(options.settings, AGENT_SETTINGS, `${kind}: the settings are AGENT_SETTINGS itself`);
    // Compared without printing: the environment holds whatever the machine has.
    assert.ok(isDeepStrictEqual(options.env, agentEnv()), `${kind}: the environment is not agentEnv()`);
    assert.ok(!(UNCHECKED_VAR in (options.env ?? {})), kind);
    // Subagent definitions are part of the options compared above; none of them names a tool of the five.
    for (const [role, agent] of Object.entries(options.agents ?? {})) assert.ok(!agent.tools?.some((t) => FIVE.includes(t)), `${kind} ${role}`);
  }
  for (const name of FIVE) assert.ok(unset.chat.allowedTools?.includes(name), `chat lists ${name}`);
});

test("Invariant 2: with the setting on, only Alfred's attended chat changes, and only in its permission mode, the five tools off allowedTools, autoMode and the variable", () => {
  prepareWorkspace();
  const s = stores();
  const off = withMode("off", () => everyKind(s));
  const shadow = withMode("shadow", () => everyKind(s));
  for (const kind of ["bot chat", "task", "revision", "asked", "ideas"] as const) {
    assert.deepEqual(normalized(shadow[kind]), normalized(off[kind]), `${kind} changed`);
  }
  const chat = shadow.chat;
  assert.equal(chat.permissionMode, "auto");
  assert.deepEqual(chat.allowedTools, off.chat.allowedTools?.filter((name) => !FIVE.includes(name)));
  assert.deepEqual([...SHADOW_TOOL_NAMES].sort(), [...FIVE].sort());
  assert.deepEqual(chat.settings, { ...AGENT_SETTINGS, autoMode: { hard_deny: ["$defaults", ...AUTO_MODE_FLOOR] } });
  const { ALFRED_AUTO_MODE: _mode, ...env } = chat.env ?? {};
  assert.ok(isDeepStrictEqual(env, { ...agentEnv(), [UNCHECKED_VAR]: "1" }), "the environment is agentEnv() and the variable");
  // Everything else is as it was: with those four put back, the two are equal.
  const back = { ...normalized(chat), permissionMode: off.chat.permissionMode, allowedTools: off.chat.allowedTools, settings: normalized(off.chat).settings, env: normalized(off.chat).env };
  assert.deepEqual(back, normalized(off.chat));
  // The shared settings object is untouched.
  assert.equal(AGENT_SETTINGS.autoMode, undefined);
  assert.equal(shadow.task.settings, AGENT_SETTINGS);
  // A value that is neither off nor shadow is refused: the options are off's.
  const unknown = withMode("on", () => everyKind(s));
  assert.deepEqual(normalized(unknown.chat), normalized(off.chat));
});

test("Invariant 3: in a shadow run nothing a group's tool writes changes without a tap on 确认, and a task_update that needs no tap applies as today", async () => {
  prepareWorkspace();
  const s = stores();
  const answers: Answer[] = [{ tap: "不要" }, { write: "确认" }, "cancel", { tap: "确认" }];
  const { ask, asked } = owner(answers);
  const chat = withMode("shadow", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks, bots: s.bots, computerAccess: s.computerAccess }));
  assert.equal(chat.permissionMode, "auto");
  const daily = { title: "简报", brief: "Write a one-line brief.", schedule: { kind: "daily", time: "08:00" }, model: "haiku", budgetUsd: 0.5 };
  for (let i = 0; i < 3; i++) {
    await callTool(chat, "task_create", daily);
    assert.equal(s.tasks.list().length, 0, `call ${i + 1} wrote a task without a tap on 确认`);
  }
  const created = await callTool(chat, "task_create", daily);
  assert.ok(!created.isError, created.text);
  assert.equal(s.tasks.list().length, 1);
  const [task] = s.tasks.list();
  assert.ok(task);
  // Pausing asks nothing and applies, as without auto mode.
  const cards = asked.length;
  await callTool(chat, "task_update", { taskId: task.id, status: "paused" });
  assert.equal(asked.length, cards);
  assert.equal(s.tasks.get(task.id)?.status, "paused");
  // A bot and a grant: 不要 and a typed 确认 write nothing.
  const more = owner([{ tap: "不要" }, { write: "确认" }]);
  const chat2 = withMode("shadow", () => agentOptions({ out: appOutbound(), model: "sonnet", ask: more.ask, tasks: s.tasks, bots: s.bots, computerAccess: s.computerAccess }));
  await callTool(chat2, "bot_propose", { id: "echo", name: "回声", description: "d", instructions: "i", model: "haiku", runBudgetUsd: 0.3, tools: [] });
  assert.equal(s.bots.get("echo"), undefined);
  await callTool(chat2, "computer_access_propose", { botId: "alfred", computerId: "mac", profile: "observe" });
  assert.equal(s.computerAccess.access.get("alfred", "mac"), undefined);
});

test("Invariant 4: in a shadow run Alfred's PreToolUse guards are those of today and still deny, and the floor is in hard_deny after $defaults", async () => {
  prepareWorkspace();
  const s = stores();
  const { ask } = owner([]);
  const off = withMode("off", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks }));
  const chat = withMode("shadow", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks }));
  assert.deepEqual(normalized(chat).hooks, normalized(off).hooks);
  const hard = chat.settings && typeof chat.settings === "object" ? chat.settings.autoMode?.hard_deny : undefined;
  assert.deepEqual(hard, ["$defaults", ...AUTO_MODE_FLOOR]);
  assert.equal(AUTO_MODE_FLOOR.length, 6);
  // A guard-refused call is denied by the hooks, which run before the permission mode is consulted.
  const denied = async (tool: string, input: Record<string, unknown>) => {
    for (const matcher of chat.hooks?.PreToolUse ?? []) {
      for (const hook of matcher.hooks) {
        const out = await hook({ hook_event_name: "PreToolUse", session_id: "s", transcript_path: "t", cwd: "/", tool_name: tool, tool_input: input, tool_use_id: "toolu_1" } as never, "toolu_1", { signal: new AbortController().signal });
        const decision = "hookSpecificOutput" in out ? out.hookSpecificOutput : undefined;
        if (decision && "permissionDecision" in decision && decision.permissionDecision === "deny") return true;
      }
    }
    return false;
  };
  assert.ok(await denied("Write", { file_path: "/etc/passwd", content: "x" }));
  assert.ok(await denied("Read", { file_path: ".git/config" }));
  assert.ok(!(await denied("Read", { file_path: "notes.md" })));
});

test("Invariant 5: in a shadow run canUseTool is still the one that denies every call that reaches it", async () => {
  prepareWorkspace();
  const s = stores();
  const chat = withMode("shadow", () => agentOptions({ out: appOutbound(), model: "sonnet", ask: owner([]).ask, tasks: s.tasks, bots: s.bots, computerAccess: s.computerAccess }));
  assert.equal(chat.canUseTool, denyPermissionPrompts);
  for (const name of [...FIVE, "Write", "WebFetch"]) {
    const answer = await chat.canUseTool?.(name, {}, { signal: new AbortController().signal, toolUseID: "t", suggestions: [] } as never);
    assert.equal(answer?.behavior, "deny", name);
  }
});

const PLANTED = ["PLANTED-TITLE-7Q", "PLANTED-BRIEF-3Z", "PLANTED-REASON-9K", "PLANTED-INPUT-4M"];

test("Invariant 6: the decisions log holds only time, run id, group, verdict, tap and the fallback flag: no argument, card text, reason or words", async () => {
  prepareWorkspace();
  const s = stores();
  const file = path.join(s.dir, "auto-decisions.jsonl");
  const decisions = new ShadowDecisions("run-6", () => {}, () => false, file);
  const { ask } = owner([{ tap: "确认" }, { write: `不要 ${PLANTED[0]}` }]);
  const wrapped = decisions.wrapAsk(ask);
  const tools = (await import("./task-tools.ts")).taskToolDefinitions(s.tasks, wrapped).map((def) => decisions.wrapTool(def));
  const create = tools.find((t) => t.name === "task_create");
  assert.ok(create);
  const args = { title: PLANTED[0], brief: PLANTED[1], schedule: { kind: "daily", time: "08:00" } };
  await create.handler(args as never, {});
  await create.handler(args as never, {});
  decisions.observe({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_d", name: "mcp__alfred__bot_propose", input: { id: PLANTED[3] } }] } } as unknown as SDKMessage);
  decisions.observe({ type: "system", subtype: "permission_denied", tool_name: "mcp__alfred__bot_propose", tool_use_id: "toolu_d", decision_reason_type: "classifier", decision_reason: PLANTED[2], message: PLANTED[2] } as unknown as SDKMessage);
  decisions.result({ type: "result", permission_denials: [{ tool_name: "mcp__alfred__bot_propose", tool_use_id: "toolu_d", tool_input: { id: PLANTED[3] } }] } as unknown as SDKResultMessage, true);
  const text = fs.readFileSync(file, "utf8");
  for (const planted of PLANTED) assert.ok(!text.includes(planted), `${planted} is in the log`);
  const lines = text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(lines.length, 3);
  for (const line of lines) assert.deepEqual(Object.keys(line), ["at", "runId", "group", "verdict", "tap", "fallback"]);
  assert.deepEqual(
    lines.map((l) => [l.runId, l.group, l.verdict, l.tap, l.fallback]),
    [
      ["run-6", "tasks", "allow", "confirm", true],
      ["run-6", "tasks", "allow", "other", true],
      ["run-6", "bots", "deny", "none", true],
    ],
  );
  // A failed write is logged and never thrown: the log's folder is a file here.
  const blocked = path.join(s.dir, "not-a-dir");
  fs.writeFileSync(blocked, "");
  assert.doesNotThrow(() => appendDecisions([{ at: "x", runId: "r", group: "tasks", verdict: "allow", tap: "none", fallback: false }], path.join(blocked, "auto-decisions.jsonl")));
});

test("Invariant 8: a denied or unchecked call of a group's tool sends the owner one line naming its card, once per call, from the frame or the result alone", () => {
  const file = path.join(tmp, "inv8.jsonl");
  const notices: string[] = [];
  const decisions = new ShadowDecisions("run-8", (text) => notices.push(text), (id) => id === "tax", file);
  const use = (id: string, name: string, input: Record<string, unknown>, parent: string | null = null) =>
    decisions.observe({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input }] } } as unknown as SDKMessage);
  const frame = (id: string, name: string, extra: Record<string, unknown> = {}) => decisions.observe({ type: "system", subtype: "permission_denied", tool_name: name, tool_use_id: id, decision_reason_type: "classifier", ...extra } as unknown as SDKMessage);
  const result = (denials: Record<string, unknown>[]) => decisions.result({ type: "result", permission_denials: denials } as unknown as SDKResultMessage, false);
  use("a", "mcp__alfred__task_create", {});
  use("b", "mcp__alfred__bot_propose", { id: "tax" });
  use("c", "mcp__alfred__computer_access_propose", { profile: "operate" });
  use("d", "WebFetch", {});
  use("e", "mcp__alfred__task_update", {}, "toolu_parent");
  frame("a", "mcp__alfred__task_create");
  frame("a", "mcp__alfred__task_create");
  frame("d", "WebFetch");
  frame("e", "mcp__alfred__task_update");
  frame("z", "mcp__alfred__bot_ask", { agent_id: "sub-1" });
  result([
    { tool_name: "mcp__alfred__task_create", tool_use_id: "a", tool_input: {} },
    { tool_name: "mcp__alfred__bot_propose", tool_use_id: "b", tool_input: { id: "tax" }, auto_mode_unchecked: "no_verdict" },
    { tool_name: "WebFetch", tool_use_id: "d", tool_input: {} },
  ]);
  result([
    { tool_name: "mcp__alfred__task_create", tool_use_id: "a", tool_input: {} },
    { tool_name: "mcp__alfred__computer_access_propose", tool_use_id: "c", tool_input: { profile: "operate" } },
  ]);
  assert.deepEqual(notices, [denialNotice("新任务"), denialNotice("改 bot"), denialNotice("电脑权限")]);
  assert.equal(denialNotice("新任务"), "自动判断没有放行这次「新任务」。要的话再说一遍。");
  assert.deepEqual(
    readDecisions(file).map((d) => [d.group, d.verdict, d.tap]),
    [
      ["tasks", "deny", "none"],
      ["bots", "unchecked", "none"],
      ["other-profile", "deny", "none"],
    ],
  );
});

test("the auto command's counts: per group the allow pairs by tap, the denials apart, and a group qualifies at 10 pairs with a tap and none declined", () => {
  const line = (group: string, verdict: string, tap: string) => ({ at: "x", runId: "r", group, verdict, tap, fallback: false }) as never;
  const many = (k: number, group: string, verdict: string, tap: string) => Array.from({ length: k }, () => line(group, verdict, tap));
  const counts = countDecisions([
    ...many(10, "tasks", "allow", "confirm"),
    ...many(3, "tasks", "allow", "none"),
    ...many(2, "tasks", "deny", "none"),
    ...many(9, "bots", "allow", "confirm"),
    ...many(3, "bots", "allow", "other"),
    ...many(11, "ask", "allow", "confirm"),
    line("ask", "allow", "decline"),
    line("computer", "unchecked", "none"),
    ...many(12, "other-profile", "allow", "confirm"),
  ]);
  const by = Object.fromEntries(counts.map((c) => [c.group, c]));
  assert.deepEqual(by.tasks, { group: "tasks", allowConfirm: 10, allowDecline: 0, allowOther: 0, allowNone: 3, deny: 2, unchecked: 0, qualifies: true });
  assert.equal(by.bots?.qualifies, false, "typed answers do not count");
  assert.equal(by.ask?.qualifies, false, "a 不要 after an allow never qualifies");
  assert.equal(by.computer?.unchecked, 1);
  assert.equal(by["other-profile"]?.qualifies, false);
  assert.deepEqual(countDecisions([]).map((c) => c.group), ["tasks", "bots", "ask", "computer"]);
  const printed = decisionLines([...many(10, "tasks", "allow", "confirm"), line("ask", "allow", "decline")]);
  assert.match(printed[0] ?? "", /^auto mode decisions: 11$/);
  assert.match(printed.find((l) => l.startsWith("tasks")) ?? "", /^tasks +10 +0 +0 +0 +0 +0 +yes$/);
  assert.match(printed.find((l) => l.startsWith("ask")) ?? "", /no \(an allow was declined\)$/);
});

// --- a provider that allows only some groups on its classifier (#586, #617) ----------------------------------------------

const TASK_TOOLS = ["mcp__alfred__task_create", "mcp__alfred__task_update"];
const OTHER_THREE = ["mcp__alfred__bot_propose", "mcp__alfred__bot_ask", "mcp__alfred__computer_access_propose"];

function withClassifier<T>(groups: string | undefined, build: () => T): T {
  if (groups === undefined) delete process.env.ALFRED_AUTO_CLASSIFIER;
  else process.env.ALFRED_AUTO_CLASSIFIER = groups;
  return build();
}

test("on deepseek with the tasks group named, the chat runs in auto mode and only the two task tools leave allowedTools", () => {
  const s = stores();
  process.env.ALFRED_PROVIDER = "deepseek";
  const off = withMode("off", () => everyKind(s));
  const shadow = withClassifier("tasks", () => withMode("shadow", () => everyKind(s)));
  assert.equal(withClassifier("tasks", () => withMode("shadow", () => autoMode())), "shadow");
  assert.deepEqual([...withClassifier("tasks", classifierGroups)], ["tasks"]);
  const chat = shadow.chat;
  assert.equal(chat.permissionMode, "auto");
  assert.deepEqual(chat.settings, { ...AGENT_SETTINGS, autoMode: { hard_deny: ["$defaults", ...AUTO_MODE_FLOOR] } });
  for (const name of TASK_TOOLS) assert.ok(off.chat.allowedTools?.includes(name) && !chat.allowedTools?.includes(name), name);
  for (const name of OTHER_THREE) assert.ok(chat.allowedTools?.includes(name), name);
  assert.deepEqual(chat.allowedTools, off.chat.allowedTools?.filter((name) => !TASK_TOOLS.includes(name)));
  // Unattended runs and a bot's chat are dontAsk, as today.
  for (const kind of ["bot chat", "task", "revision", "asked", "ideas"] as const) {
    assert.equal(shadow[kind].permissionMode, "dontAsk", kind);
    assert.deepEqual(normalized(shadow[kind]), normalized(off[kind]), kind);
  }
});

test("on deepseek, names the profile does not allow are ignored with a start line naming them; unset or empty is dontAsk with every tool listed", (t) => {
  const s = stores();
  const info = t.mock.method(log, "info", () => {});
  const error = t.mock.method(log, "error", () => {});
  process.env.ALFRED_PROVIDER = "deepseek";
  const off = withMode("off", () => everyKind(s));
  const chat = withClassifier("tasks bots ask computer", () => withMode("shadow", () => everyKind(s).chat));
  assert.equal(chat.permissionMode, "auto");
  assert.deepEqual(chat.allowedTools, off.chat.allowedTools?.filter((name) => !TASK_TOOLS.includes(name)));
  withClassifier("tasks bots ask computer", () => withMode("shadow", () => checkAutoMode()));
  const lines = [...info.mock.calls, ...error.mock.calls].map((c) => String(c.arguments[0])).join("\n");
  assert.match(lines, /tasks/);
  for (const name of ["bots", "ask", "computer"]) assert.match(lines, new RegExp(name));
  assert.match(lines, /stay/);
  for (const groups of [undefined, "", "bots ask computer", "bogus"]) {
    const plain = withClassifier(groups, () => withMode("shadow", () => everyKind(s).chat));
    assert.equal(plain.permissionMode, "dontAsk", String(groups));
    assert.equal(plain.settings, AGENT_SETTINGS, String(groups));
    assert.deepEqual(plain.allowedTools, off.chat.allowedTools, String(groups));
    assert.equal(withClassifier(groups, () => withMode("shadow", () => autoMode())), "off", String(groups));
  }
});

test("on deepseek only the tasks tools are decided: a bot_propose call logs no decision, a task_create call logs allow/none", async () => {
  prepareWorkspace();
  const s = stores();
  process.env.ALFRED_PROVIDER = "deepseek";
  const file = path.join(s.dir, "auto-decisions.jsonl");
  const decisions = new ShadowDecisions("run-ds", () => {}, () => false, file);
  const { ask } = owner([{ tap: "确认" }]);
  const chat = withClassifier("tasks", () => withMode("shadow", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks, bots: s.bots, decisions })));
  await callTool(chat, "bot_propose", { id: "x", name: "X", description: "d", instructions: "i" });
  await callTool(chat, "task_create", { title: "简报", brief: "Write a one-line brief.", schedule: { kind: "daily", time: "08:00" }, model: "haiku", budgetUsd: 0.5 });
  decisions.close();
  assert.deepEqual(readDecisions(file).map((d) => d.group), ["tasks"]);
});

test("on anthropic the shadow chat's options are the same whether the classifier names tasks or nothing: the five tools off allowedTools", () => {
  const s = stores();
  for (const provider of [undefined, "anthropic"]) {
    if (provider) process.env.ALFRED_PROVIDER = provider;
    const off = withMode("off", () => everyKind(s).chat);
    for (const groups of [undefined, "tasks"]) {
      const chat = withClassifier(groups, () => withMode("shadow", () => everyKind(s).chat));
      assert.equal(chat.permissionMode, "auto");
      assert.deepEqual(chat.allowedTools, off.allowedTools?.filter((name) => !FIVE.includes(name)));
    }
  }
});

test("on anthropic auto mode and the classifier groups are as configured", () => {
  const s = stores();
  for (const provider of [undefined, "anthropic"]) {
    if (provider) process.env.ALFRED_PROVIDER = provider;
    process.env.ALFRED_AUTO_CLASSIFIER = "tasks";
    assert.equal(withMode("shadow", () => autoMode()), "shadow");
    assert.equal(withMode("off", () => autoMode()), "off");
    assert.deepEqual([...classifierGroups()], ["tasks"]);
    assert.equal(withMode("shadow", () => everyKind(s).chat).permissionMode, "auto");
  }
});

test("a profile with no group allowed (an openrouter probe profile) is off whatever the setting says, with one start line", (t) => {
  const info = t.mock.method(log, "info", () => {});
  (PROVIDERS as Record<string, unknown>).probe = { ...PROVIDERS.deepseek, name: "probe", classifierGroups: [] };
  try {
    process.env.ALFRED_PROVIDER = "probe";
    process.env.ALFRED_AUTO_CLASSIFIER = "tasks";
    assert.equal(withMode("shadow", () => autoMode()), "off");
    assert.equal(classifierGroups().size, 0);
    withMode("shadow", () => checkAutoMode());
    assert.equal(info.mock.callCount(), 1);
    assert.match(String(info.mock.calls[0]?.arguments[0]), /probe.*card/);
  } finally {
    delete (PROVIDERS as Record<string, unknown>).probe;
  }
});

test("auto mode follows the chat's provider (#603): the chat on a profile with no group is dontAsk with every tool listed while the instance's provider allows tasks", (t) => {
  t.mock.method(log, "info", () => {});
  const s = stores();
  process.env.ALFRED_PROVIDER = "deepseek";
  process.env.ALFRED_AUTO_CLASSIFIER = "tasks";
  // Unset: the chat is on deepseek, in auto mode with the two task tools off allowedTools.
  const off = withMode("off", () => everyKind(s));
  const unset = withMode("shadow", () => everyKind(s));
  assert.equal(unset.chat.permissionMode, "auto");
  assert.deepEqual(unset.chat.allowedTools, off.chat.allowedTools?.filter((name) => !TASK_TOOLS.includes(name)));
  // The chat on a profile that allows no group: dontAsk with every card, whatever the settings and the instance's profile say.
  (PROVIDERS as Record<string, unknown>).probe = { ...PROVIDERS.deepseek, name: "probe", classifierGroups: [] };
  try {
    process.env.ALFRED_CHAT_PROVIDER = "probe";
    assert.equal(withMode("shadow", () => autoMode()), "off");
    assert.equal(classifierGroups().size, 0);
    const shadow = withMode("shadow", () => everyKind(s));
    const plain = withMode("off", () => everyKind(s));
    assert.equal(shadow.chat.permissionMode, "dontAsk");
    assert.equal(shadow.chat.settings, AGENT_SETTINGS);
    for (const name of FIVE) assert.ok(shadow.chat.allowedTools?.includes(name), name);
    assert.deepEqual(shadow.chat.allowedTools, plain.chat.allowedTools);
    assert.equal(shadow.chat.env?.[UNCHECKED_VAR], undefined);
    for (const kind of ["bot chat", "task", "revision", "asked", "ideas"] as const) assert.equal(shadow[kind].permissionMode, "dontAsk", kind);
  } finally {
    delete (PROVIDERS as Record<string, unknown>).probe;
  }
});

test("the chat on openai (#256 item 42): tasks go to the classifier, every other card stays, and only the chat runs in auto mode", async (t) => {
  t.mock.method(log, "info", () => {});
  const s = stores();
  process.env.ALFRED_PROVIDER = "deepseek";
  process.env.ALFRED_OPENAI_API_KEY = "sk-openai-test";
  process.env.ALFRED_CHAT_PROVIDER = "openai";
  await ensureProvider(PROVIDERS.openai);
  try {
    const off = withMode("off", () => everyKind(s));
    // Unnamed: off, as on any profile that allows only some groups.
    assert.equal(withMode("shadow", () => autoMode()), "off");
    process.env.ALFRED_AUTO_CLASSIFIER = "tasks bots";
    assert.equal(withMode("shadow", () => autoMode()), "shadow");
    assert.deepEqual([...classifierGroups()], ["tasks"], "a group openai does not allow is ignored");
    const shadow = withMode("shadow", () => everyKind(s));
    assert.equal(shadow.chat.permissionMode, "auto");
    assert.deepEqual(shadow.chat.allowedTools, off.chat.allowedTools?.filter((name) => !TASK_TOOLS.includes(name)));
    for (const name of FIVE.filter((name) => !TASK_TOOLS.includes(name))) assert.ok(shadow.chat.allowedTools?.includes(name), name);
    for (const kind of ["bot chat", "task", "revision", "asked", "ideas"] as const) assert.equal(shadow[kind].permissionMode, "dontAsk", kind);
    const info = t.mock.method(log, "info", () => {});
    withMode("shadow", () => checkAutoMode());
    assert.match(String(info.mock.calls[0]?.arguments[0]), /provider openai: the classifier judges only tasks/);
  } finally {
    await stopProvider();
    delete process.env.ALFRED_OPENAI_API_KEY;
  }
});
