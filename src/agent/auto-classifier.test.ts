// The tasks group on auto mode's classifier (#568): ALFRED_AUTO_CLASSIFIER=tasks in a shadow run. The options of every kind of
// run, canUseTool's card for a call the classifier hands to it, the decisions log and the `auto` command's marks. No model is
// called; the tools are called through the options' own server, and canUseTool directly, as the CLI would.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

import type { CanUseTool, Options, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

import type { Question } from "../api/schema.ts";
import { appOutbound } from "../channels.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-auto-classifier-")));
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
delete process.env.ALFRED_AUTO_MODE;
delete process.env.ALFRED_AUTO_CLASSIFIER;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.ALFRED_AUTO_MODE;
  delete process.env.ALFRED_AUTO_CLASSIFIER;
});

const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { SHADOW_SETTINGS } = await import("./config.ts");
const { ShadowDecisions, classifierGroups, decisionLines, denialNotice, readDecisions } = await import("./auto-mode.ts");
const { denyPermissionPrompts } = await import("./questions.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { BotStore } = await import("../bots/store.ts");
const { ComputerAccess } = await import("../computers/access.ts");
const { EventLog } = await import("../events.ts");
const { RunRecorder } = await import("../runs.ts");

let n = 0;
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
function owner(answers: Answer[] = []) {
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

function withEnv<T>(mode: string | undefined, groups: string | undefined, build: () => T): T {
  const set = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
  set("ALFRED_AUTO_MODE", mode);
  set("ALFRED_AUTO_CLASSIFIER", groups);
  try {
    return build();
  } finally {
    delete process.env.ALFRED_AUTO_MODE;
    delete process.env.ALFRED_AUTO_CLASSIFIER;
  }
}

/** The options of every kind of run, built the way the handler builds them. */
function everyKind(s: ReturnType<typeof stores>, ask = owner().ask, decisions?: InstanceType<typeof ShadowDecisions>) {
  const botAsk = async () => ({ kind: "refused" as const, reason: "x" });
  const shared = { out: appOutbound(), model: "sonnet" as const, tasks: s.tasks, bots: s.bots, computerAccess: s.computerAccess, botAsk };
  const recorder = new RunRecorder({ kind: "ask", title: "t", botId: BOT.id, parentRunId: "caller", askedBy: "alfred", events: s.events });
  return {
    chat: agentOptions({ ...shared, ask, decisions }),
    "bot chat": agentOptions({ ...shared, ask, bot: BOT }),
    task: agentOptions({ ...shared, task: { budgetUsd: 1 } }),
    revision: agentOptions({ ...shared, revision: { budgetUsd: 1 } }),
    asked: agentOptions({ ...shared, bot: BOT, asked: { budgetUsd: 1 }, run: recorder }),
  };
}

/** Options as data, so two builds of the same run compare equal; the environment by its names only. */
function normalized(options: Options): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(options, (key, value: unknown) => {
      if (typeof value === "function") return "[function]";
      if (key === "abortController") return undefined;
      if (key === "env" && value && typeof value === "object") return Object.keys(value).filter((k) => !k.startsWith("ALFRED_AUTO_")).sort();
      const server = value as { type?: string; name?: string; instance?: { _registeredTools: Record<string, { description?: string }> } } | null;
      if (server && typeof server === "object" && server.type === "sdk" && server.instance) {
        return { type: "sdk", name: server.name, tools: Object.entries(server.instance._registeredTools).map(([name, t]) => ({ name, description: t.description })) };
      }
      return value;
    }),
  ) as Record<string, unknown>;
}

async function callTool(options: Options, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } };
  const tool = server.instance._registeredTools[name];
  assert.ok(tool, name);
  const result = (await tool.handler(args, {})) as { content: { text: string }[]; isError?: boolean };
  return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError === true };
}

const ALFRED = { name: "alfred", source: "sdk" };
function permit(options: Options, name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const canUseTool = options.canUseTool as CanUseTool;
  return canUseTool(name, input, { signal: new AbortController().signal, toolUseID: (extra.toolUseID as string) ?? "toolu_1", requestId: "r", mcpServer: name.startsWith("mcp__alfred__") ? ALFRED : undefined, ...extra } as never);
}

const DAILY = { title: "简报", brief: "Write a one-line brief.", schedule: { kind: "daily", time: "08:00" }, model: "haiku", budgetUsd: 0.5 };
const OTHER_TOOLS = ["mcp__alfred__bot_propose", "mcp__alfred__bot_ask", "mcp__alfred__computer_access_propose", "mcp__alfred__task_list", "Write", "Bash", "WebFetch", "AskUserQuestion"];

test("Invariant 1: a call outside the tasks group that reaches canUseTool is denied, with the switch set or not; so is a subagent's task call and another server's tool of the same name", async () => {
  prepareWorkspace();
  const s = stores();
  for (const [mode, groups] of [[undefined, undefined], ["shadow", undefined], ["shadow", "tasks"], [undefined, "tasks"], ["off", "tasks"]] as const) {
    const chat = withEnv(mode, groups, () => agentOptions({ out: appOutbound(), model: "sonnet", ask: owner([{ tap: "确认" }]).ask, tasks: s.tasks, bots: s.bots, computerAccess: s.computerAccess }));
    if (!(mode === "shadow" && groups === "tasks")) assert.equal(chat.canUseTool, denyPermissionPrompts, `${mode}/${groups}: canUseTool is today's`);
    for (const name of OTHER_TOOLS) assert.equal((await permit(chat, name, {}))?.behavior, "deny", `${mode}/${groups}: ${name}`);
  }
  const { ask, asked } = owner([{ tap: "确认" }, { tap: "确认" }]);
  const chat = withEnv("shadow", "tasks", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks, bots: s.bots }));
  assert.notEqual(chat.canUseTool, denyPermissionPrompts);
  assert.equal((await permit(chat, "mcp__alfred__task_create", DAILY, { agentID: "sub-1" }))?.behavior, "deny", "a subagent's call");
  assert.equal((await permit(chat, "mcp__alfred__task_create", DAILY, { mcpServer: { name: "alfred", source: "user" } }))?.behavior, "deny", "a configured server named alfred");
  assert.equal(asked.length, 0, "no card for either");
  assert.equal(s.tasks.list().length, 0);
});

test("Invariant 2 and acceptance 2: a task call handed to canUseTool shows exactly one card, the tool's own, and the tap decides; the tool does not ask again", async () => {
  prepareWorkspace();
  const s = stores();
  const file = path.join(s.dir, "auto-decisions.jsonl");
  const notices: string[] = [];
  const decisions = new ShadowDecisions("run-2", (text) => notices.push(text), () => false, file);
  const { ask, asked } = owner([{ tap: "确认" }, { tap: "不要" }, { write: "确认" }, "cancel", { tap: "确认" }]);
  const chat = withEnv("shadow", "tasks", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks, bots: s.bots, decisions }));
  // The card it shows is the one task_create shows today, with the switch unset.
  const today = owner([{ tap: "不要" }]);
  const shadow = withEnv("shadow", undefined, () => agentOptions({ out: appOutbound(), model: "sonnet", ask: today.ask, tasks: s.tasks, bots: s.bots }));
  await callTool(shadow, "task_create", DAILY);

  const allowed = await permit(chat, "mcp__alfred__task_create", DAILY, { toolUseID: "toolu_ok" });
  assert.equal(allowed?.behavior, "allow");
  assert.deepEqual(asked, today.asked, "the same header, text and buttons as today's card");
  const created = await callTool(chat, "task_create", DAILY);
  assert.ok(!created.isError, created.text);
  assert.equal(asked.length, 1, "the tool showed no second card");
  assert.equal(s.tasks.list().length, 1);

  // 不要, a typed 确认 and a cancelled card each deny, with what the agent is told today, and write nothing.
  for (const [id, pattern] of [["toolu_no", /declined/], ["toolu_typed", /did not tap/], ["toolu_cancel", /cancelled/]] as const) {
    const denied = await permit(chat, "mcp__alfred__task_create", DAILY, { toolUseID: id });
    assert.equal(denied?.behavior, "deny", id);
    assert.match(denied?.behavior === "deny" ? denied.message : "", pattern);
  }
  assert.equal(asked.length, 4);
  assert.equal(s.tasks.list().length, 1);
  // The SDK books an answer of canUseTool's in the result's denials: that is the owner's answer, so no notice and no second line.
  decisions.result({ type: "result", permission_denials: ["toolu_no", "toolu_typed", "toolu_cancel"].map((id) => ({ tool_name: "mcp__alfred__task_create", tool_use_id: id, tool_input: DAILY })) } as unknown as SDKResultMessage, false);

  // task_update: a change that needs a tap gets 改任务 there, and the tool applies it with no card of its own.
  const [task] = s.tasks.list();
  assert.ok(task);
  const change = { taskId: task.id, schedule: { kind: "daily", time: "09:00" } };
  assert.equal((await permit(chat, "mcp__alfred__task_update", change, { toolUseID: "toolu_up" }))?.behavior, "allow");
  assert.equal(asked.at(-1)?.header, "改任务");
  assert.ok(!(await callTool(chat, "task_update", change)).isError);
  assert.equal(asked.length, 5);
  assert.deepEqual(s.tasks.get(task.id)?.schedule, { kind: "daily", time: "09:00" });
  // A pause needs no card today, so none here: it is let through to the tool, which applies it.
  assert.equal((await permit(chat, "mcp__alfred__task_update", { taskId: task.id, status: "paused" }, { toolUseID: "toolu_pause" }))?.behavior, "allow");
  assert.equal(asked.length, 5);

  decisions.close();
  assert.deepEqual(notices, []);
  assert.deepEqual(
    readDecisions(file).map((d) => [d.group, d.verdict, d.tap]),
    [
      ["tasks", "ask", "confirm"],
      ["tasks", "ask", "decline"],
      ["tasks", "ask", "other"],
      ["tasks", "ask", "other"],
      ["tasks", "ask", "confirm"],
    ],
    "one line per call asked, with the tap taken there, and none from the tool it then ran",
  );
});

test("Invariant 3 and acceptance 1, 6: a task call runs with no card only in Alfred's attended shadow chat with tasks on the switch; it is logged allow/none", async () => {
  prepareWorkspace();
  const s = stores();
  const file = path.join(s.dir, "auto-decisions.jsonl");
  const decisions = new ShadowDecisions("run-3", () => {}, () => false, file);
  const { ask, asked } = owner([]);
  const on = withEnv("shadow", "tasks", () => everyKind(s, ask, decisions));
  const created = await callTool(on.chat, "task_create", DAILY);
  assert.ok(!created.isError, created.text);
  assert.doesNotMatch(created.text, /owner confirmed/, "the agent is not told the owner confirmed");
  assert.equal(asked.length, 0, "no card");
  assert.equal(s.tasks.list().length, 1);
  decisions.close();
  assert.deepEqual(readDecisions(file).map((d) => [d.group, d.verdict, d.tap]), [["tasks", "allow", "none"]]);

  // Every other kind of run is today's, switch set or not.
  const shadow = withEnv("shadow", undefined, () => everyKind(s, ask));
  for (const kind of ["bot chat", "task", "revision", "asked"] as const) assert.deepEqual(normalized(on[kind]), normalized(shadow[kind]), `${kind} changed`);
  // In Alfred's chat only the canUseTool callback and the task tools' results differ: the options are otherwise the shadow run's.
  assert.deepEqual(normalized(on.chat), normalized(shadow.chat));
  // normalized() hides functions: canUseTool by identity. A bot's chat keeps today's; an unattended run has none.
  assert.equal(on["bot chat"].canUseTool, denyPermissionPrompts);
  for (const kind of ["task", "revision", "asked"] as const) assert.equal(on[kind].canUseTool, undefined, kind);
  assert.equal(on.chat.settings, SHADOW_SETTINGS);
  assert.equal(on.chat.permissionMode, "auto");

  // Mode unset, off, or refused; the switch empty, or naming no group that can leave its card: the card path is today's.
  for (const [mode, groups] of [[undefined, "tasks"], ["off", "tasks"], ["on", "tasks"], ["shadow", ""], ["shadow", "bots"], ["shadow", "Tasks,ask"], ["shadow", "bogus"]] as const) {
    const card = owner([{ tap: "不要" }]);
    const chat = withEnv(mode, groups, () => agentOptions({ out: appOutbound(), model: "sonnet", ask: card.ask, tasks: s.tasks, bots: s.bots }));
    const before = s.tasks.list().length;
    await callTool(chat, "task_create", DAILY);
    assert.deepEqual(card.asked.map((q) => q.header), ["新任务"], `${mode}/${groups}: the card is shown`);
    assert.equal(s.tasks.list().length, before, `${mode}/${groups}: 不要 wrote nothing`);
    assert.equal(chat.canUseTool, denyPermissionPrompts, `${mode}/${groups}`);
    if (mode !== "shadow") assert.equal(chat.permissionMode, "dontAsk", `${mode}/${groups}`);
  }
  // A bot's chat with the switch set: its task tools, where it has them, still ask (a bot's chat is never given the task tools).
  assert.ok(!on["bot chat"].allowedTools?.includes("mcp__alfred__task_create"));
});

test("Invariant 4: the switch is read at each run and defaults to off; unknown names are ignored", async () => {
  prepareWorkspace();
  const s = stores();
  assert.deepEqual([...withEnv("shadow", undefined, classifierGroups)], []);
  assert.deepEqual([...withEnv("shadow", " tasks , bogus bots", classifierGroups)], ["tasks"]);
  const cards: string[] = [];
  for (const groups of [undefined, "tasks", undefined, "tasks"]) {
    const card = owner([{ tap: "确认" }]);
    const chat = withEnv("shadow", groups, () => agentOptions({ out: appOutbound(), model: "sonnet", ask: card.ask, tasks: s.tasks, bots: s.bots }));
    await callTool(chat, "task_create", { ...DAILY, title: `t${cards.length}` });
    cards.push(card.asked.length ? "card" : "none");
  }
  assert.deepEqual(cards, ["card", "none", "card", "none"]);
});

test("Invariant 5: with the switch set the guards, the floor and the caps are those of a shadow run, and a task's cap is still checked in code", async () => {
  prepareWorkspace();
  const s = stores();
  const { ask, asked } = owner([{ tap: "确认" }]);
  const on = withEnv("shadow", "tasks", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks }));
  const shadow = withEnv("shadow", undefined, () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks }));
  assert.deepEqual(normalized(on).hooks, normalized(shadow).hooks);
  assert.deepEqual(on.settings, shadow.settings);
  assert.deepEqual(on.allowedTools, shadow.allowedTools);
  // Over the cap: the tool refuses it with no card, and canUseTool denies it before any card.
  const over = { ...DAILY, budgetUsd: 50 };
  const result = await callTool(on, "task_create", over);
  assert.ok(result.isError, result.text);
  assert.equal(s.tasks.list().length, 0);
  const answer = await permit(on, "mcp__alfred__task_create", over);
  assert.equal(answer?.behavior, "deny");
  assert.match(answer?.behavior === "deny" ? answer.message : "", /budgetUsd/);
  assert.equal(asked.length, 0);
  // That refusal is canUseTool's, not the classifier's: its denial in the result gets no notice and no line.
  const file = path.join(s.dir, "auto-decisions.jsonl");
  const notices: string[] = [];
  const decisions = new ShadowDecisions("run-5", (text) => notices.push(text), () => false, file);
  const chat = withEnv("shadow", "tasks", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks, decisions }));
  assert.equal((await permit(chat, "mcp__alfred__task_create", over, { toolUseID: "toolu_over" }))?.behavior, "deny");
  decisions.result({ type: "result", permission_denials: [{ tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_over", tool_input: over }] } as unknown as SDKResultMessage, false);
  decisions.close();
  assert.deepEqual(notices, []);
  assert.deepEqual(readDecisions(file), []);
});

test("Acceptance 3: a classifier deny of a task call on the classifier gives no card and the one-line notice, as in shadow", async () => {
  const file = path.join(tmp, "deny.jsonl");
  const notices: string[] = [];
  const decisions = new ShadowDecisions("run-d", (text) => notices.push(text), () => false, file);
  decisions.observe({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_d", name: "mcp__alfred__task_create", input: {} }] } } as unknown as SDKMessage);
  decisions.observe({ type: "system", subtype: "permission_denied", tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_d", decision_reason_type: "classifier" } as unknown as SDKMessage);
  decisions.result({ type: "result", permission_denials: [{ tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_d", tool_input: {} }] } as unknown as SDKResultMessage, false);
  assert.deepEqual(notices, [denialNotice("新任务")]);
  assert.deepEqual(readDecisions(file).map((d) => [d.group, d.verdict, d.tap]), [["tasks", "deny", "none"]]);
});

test("the auto command marks a group on the classifier, which then does not qualify, and counts the calls asked through canUseTool", () => {
  const line = (group: string, verdict: string, tap: string) => ({ at: "x", runId: "r", group, verdict, tap, fallback: false }) as never;
  const lines = [...Array.from({ length: 10 }, () => line("tasks", "allow", "confirm")), line("tasks", "allow", "none"), line("tasks", "ask", "decline")];
  const printed = decisionLines(lines, new Set(["tasks"]));
  assert.match(printed[1] ?? "", /^group .* unchecked +ask +qualifies$/);
  assert.match(printed.find((l) => l.startsWith("tasks")) ?? "", /^tasks +10 +0 +0 +1 +0 +0 +1 +on the classifier \(not counted\)$/);
  assert.match(printed.find((l) => l.startsWith("bots")) ?? "", /^bots +0 +0 +0 +0 +0 +0 +0 +no \(0 of 10\)$/);
  // The default is the setting, read now.
  assert.match(withEnv("shadow", "tasks", () => decisionLines([])).find((l) => l.startsWith("tasks")) ?? "", /on the classifier/);
  assert.doesNotMatch(withEnv("shadow", undefined, () => decisionLines([])).join("\n"), /classifier|unchecked +ask/);
  assert.doesNotMatch(withEnv(undefined, "tasks", () => decisionLines([])).join("\n"), /classifier|unchecked +ask/, "not on the classifier while auto mode is off");
});

test("a confirmed 改任务 applies only the change its card showed, even when the task changed while the card was open", async () => {
  prepareWorkspace();
  const s = stores();
  const task = s.tasks.create({ ...DAILY, schedule: { kind: "daily", time: "08:00" } } as never, "chat");
  const asked: Question[] = [];
  // The owner pauses the task in the app while the card is open, then taps 确认.
  const ask = async (questions: Question[]) => {
    const [q] = questions;
    assert.ok(q);
    asked.push(q);
    s.tasks.update(task.id, { status: "paused" });
    return { answers: { [q.question]: "确认" }, via: "tap" as const };
  };
  const decisions = new ShadowDecisions("run-race", () => {}, () => false, path.join(s.dir, "auto-decisions.jsonl"));
  const chat = withEnv("shadow", "tasks", () => agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks: s.tasks, bots: s.bots, decisions }));
  // status "active" is no change on an active task, so the card shows only the schedule.
  const input = { taskId: task.id, status: "active", schedule: { kind: "daily", time: "10:00" } };
  const allowed = await permit(chat, "mcp__alfred__task_update", input, { toolUseID: "toolu_race" });
  assert.equal(allowed?.behavior, "allow");
  assert.equal(asked.length, 1);
  assert.doesNotMatch(asked[0]?.question ?? "", /状态/);
  const updatedInput = allowed?.behavior === "allow" ? (allowed.updatedInput as Record<string, unknown>) : input;
  const result = await callTool(chat, "task_update", updatedInput);
  assert.ok(!result.isError, result.text);
  assert.equal(asked.length, 1, "no second card");
  const after = s.tasks.get(task.id);
  assert.deepEqual(after?.schedule, { kind: "daily", time: "10:00" });
  assert.equal(after?.status, "paused", "the pause made while the card was open stays");
  decisions.close();
});
