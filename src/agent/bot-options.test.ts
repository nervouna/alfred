// What a bot's chat run is built from: its record's model, budget and tools, and the system prompt with its context.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

import type { Bot } from "../api/schema.ts";
import { appOutbound } from "../channels.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-bot-options-")));
const workspace = path.join(tmp, "workspace");
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
process.env.ALFRED_WORKBENCH = "";
process.env.ALFRED_WORKBENCH_URL = "";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { MODELS, systemPrompt } = await import("./config.ts");
const { EXTERNAL_SERVERS_FILE } = await import("./external.ts");
const { ensureBotHome } = await import("../bots/home.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { RULES_MAX_BYTES } = await import("./rules.ts");

const BOT: Bot = {
  id: "tax",
  name: "报税助手",
  description: "Helps the owner with tax filing",
  instructions: "Answer only about tax. Keep working notes in your notes folder.",
  model: "haiku",
  runBudgetUsd: 0.5,
  tools: [],
  createdAt: "2026-11-28T08:00:00.000Z",
  updatedAt: "2026-11-28T08:00:00.000Z",
};
const bot = (tools: string[]): Bot => ({ ...BOT, tools });
const ask = async () => ({ cancelled: true as const });
const FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

const entry = (tools: string[]) => ({ type: "http", url: "https://mcp.example.com/mcp", tools, unattended: [], subagents: tools });

function writeServers(content: unknown): void {
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, JSON.stringify(content));
}

afterEach(() => fs.rmSync(EXTERNAL_SERVERS_FILE, { force: true }));

function botOptions(tools: string[], more: Partial<Parameters<typeof agentOptions>[0]> = {}) {
  prepareWorkspace();
  ensureBotHome(workspace, BOT.id);
  return agentOptions({ out: appOutbound(), model: "opus", ask, bot: bot(tools), ...more });
}

test("a bot's run takes its model and run budget from the record, whatever model the caller names", () => {
  const options = botOptions([]);
  assert.equal(options.model, MODELS.haiku);
  assert.equal(options.maxBudgetUsd, 0.5);
  assert.equal(options.cwd, workspace);
  assert.equal(options.permissionMode, "dontAsk");
  assert.notEqual(agentOptions({ out: appOutbound(), model: "opus", ask }).maxBudgetUsd, 0.5, "Alfred's budget is the setting's");
});

test("with no tools named a bot is offered the file tools, Skill, AskUserQuestion, deliver, move_file and render_pdf, and nothing else", () => {
  const options = botOptions([]);
  assert.deepEqual(options.tools, [...FILE_TOOLS, "Skill", "AskUserQuestion"]);
  assert.deepEqual(options.allowedTools, [...FILE_TOOLS, "Skill", "mcp__alfred__deliver", "mcp__alfred__move_file", "mcp__alfred__render_pdf"]);
  assert.equal(options.agents, undefined, "no Agent tool, so no roles");
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["alfred"]);
  assert.doesNotMatch(String(options.systemPrompt), /# Delegating to subagents/);
});

test("the tools a bot names are added: WebSearch, WebFetch, Agent with TaskStop and the roles, and Alfred's generate_image", () => {
  const options = botOptions(["WebSearch", "WebFetch", "Agent", "mcp__alfred__generate_image"]);
  assert.deepEqual(options.tools, [...FILE_TOOLS, "WebSearch", "WebFetch", "Skill", "Agent", "TaskStop", "AskUserQuestion"]);
  for (const name of ["WebSearch", "WebFetch", "Agent", "TaskStop", "mcp__alfred__generate_image"]) assert.ok(options.allowedTools?.includes(name), name);
  assert.deepEqual(Object.keys(options.agents ?? {}).sort(), ["collector", "researcher", "writer"]);
  assert.match(String(options.systemPrompt), /# Delegating to subagents/);

  const web = botOptions(["WebSearch"]);
  assert.ok(web.allowedTools?.includes("WebSearch") && !web.allowedTools.includes("WebFetch") && !web.allowedTools.includes("Agent"));
  assert.ok(!web.allowedTools?.includes("mcp__alfred__generate_image"));
});

test("a bot gets no task tools and no spend_query, though the same call gives Alfred both", () => {
  prepareWorkspace();
  const tasks = new TaskStore();
  const alfred = agentOptions({ out: appOutbound(), model: "sonnet", ask, tasks });
  assert.ok(alfred.allowedTools?.includes("mcp__alfred__task_list"));
  assert.ok(alfred.allowedTools?.includes("mcp__alfred__spend_query"));
  const options = botOptions(["Agent"], { tasks });
  assert.ok(!options.allowedTools?.some((name) => name.startsWith("mcp__alfred__task_")));
  assert.ok(!options.allowedTools?.includes("mcp__alfred__spend_query"));
  assert.doesNotMatch(String(options.systemPrompt), /# Tasks/);
});

test("a name in bot.tools that is none of the tools is ignored and reported once", () => {
  const ignored: string[][] = [];
  const options = botOptions(["WebSearch", "bogus", "mcp__missing__x", "mcp__alfred__task_list", "mcp__alfred__deliver"], { onIgnoredTools: (names) => ignored.push(names) });
  assert.deepEqual(ignored, [["bogus", "mcp__missing__x", "mcp__alfred__task_list", "mcp__alfred__deliver"]]);
  assert.ok(!options.allowedTools?.some((name) => ["bogus", "mcp__missing__x", "mcp__alfred__task_list"].includes(name)));
  assert.equal(options.allowedTools?.filter((name) => name === "mcp__alfred__deliver").length, 1);
  botOptions(["WebSearch"], { onIgnoredTools: (names) => ignored.push(names) });
  assert.equal(ignored.length, 1, "nothing is reported when every name matches");
});

const SPEND = "mcp__alfred__spend_query";
const alfredToolNames = (options: ReturnType<typeof agentOptions>): string[] => {
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, unknown> } };
  return Object.keys(server.instance._registeredTools);
};

test("a bot that names spend_query has it in its chat, its task run and its revision run; a bot that does not has it in none; Alfred's task run has not", () => {
  prepareWorkspace();
  const tasks = new TaskStore();
  const runs = (tools: string[]) => ({
    "its chat": botOptions(tools, { tasks }),
    "its task run": botOptions(tools, { ask: undefined, task: { budgetUsd: 1 } }),
    "its revision run": botOptions(tools, { ask: undefined, revision: { budgetUsd: 1 } }),
  });
  for (const [what, options] of Object.entries(runs([SPEND]))) {
    assert.ok(options.allowedTools?.includes(SPEND), what);
    assert.ok(alfredToolNames(options).includes("spend_query"), what);
    assert.ok(!options.allowedTools?.some((name) => name.startsWith("mcp__alfred__task_")), `${what}: still no task tools`);
  }
  for (const [what, options] of Object.entries(runs(["WebSearch", "Agent"]))) {
    assert.ok(!options.allowedTools?.includes(SPEND), what);
    assert.ok(!alfredToolNames(options).includes("spend_query"), what);
  }
  const alfredTask = agentOptions({ out: appOutbound(), model: "sonnet", task: { budgetUsd: 1 } });
  assert.ok(!alfredTask.allowedTools?.includes(SPEND));
  assert.ok(!alfredToolNames(alfredTask).includes("spend_query"));
  assert.ok(agentOptions({ out: appOutbound(), model: "sonnet", ask }).allowedTools?.includes(SPEND), "Alfred's attended chat keeps it");
});

test("a subagent's call of spend_query is denied in a bot's run that has the tool, as in Alfred's", async () => {
  const { checkSubagentTool, subagentGuard } = await import("./subagents.ts");
  assert.match(checkSubagentTool(SPEND) ?? "", /Subagents may not query/);
  const options = botOptions([SPEND, "Agent"], { ask: undefined, task: { budgetUsd: 1 } });
  assert.ok(options.allowedTools?.includes(SPEND));
  const guard = subagentGuard(workspace);
  const input = { hook_event_name: "PreToolUse", tool_name: SPEND, tool_input: { group_by: "bot" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "", agent_id: "a1", agent_type: "researcher" };
  const out = await guard.hooks[0]?.(input as never, "t", { signal: new AbortController().signal });
  assert.equal((out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, "deny");
});

test("the prompt that makes bots and the refusal of a proposal both list spend_query", () => {
  assert.match(systemPrompt(new Date("2026-12-01T01:00:00Z"), { botProposals: "propose" }), /mcp__alfred__bot_propose, mcp__alfred__bot_ask \(asks another bot; every ask needs the owner's tap\), mcp__alfred__watcher_propose, mcp__alfred__spend_query and the configured/);
});

test("the bot section says the agent chooses the tools and speaks of them by what they do", () => {
  const section = systemPrompt(new Date("2026-12-01T01:00:00Z"), { botProposals: "propose" });
  assert.match(section, /Choose a bot's tools yourself, from what the owner wants the bot to do\. Never ask the owner for a tool's name, and speak of tools to the owner by what they do, not by name\./);
});

test("external MCP tools come by full name or by `mcp__<server>` for the whole server, and only the configured policy's tools", async () => {
  writeServers({ ext: entry(["search", "post", "read"]), other: entry(["list", "get"]), idle: entry(["x"]) });
  const none = botOptions([]);
  assert.deepEqual(Object.keys(none.mcpServers ?? {}), ["alfred"], "a server the bot names nothing of is not attached");

  const options = botOptions(["mcp__ext__search", "mcp__other"]);
  assert.deepEqual(Object.keys(options.mcpServers ?? {}).sort(), ["alfred", "ext", "other"]);
  const external = (options.allowedTools ?? []).filter((name) => name.startsWith("mcp__") && !name.startsWith("mcp__alfred__")).sort();
  assert.deepEqual(external, ["mcp__ext__search", "mcp__other__get", "mcp__other__list"]);

  // The guard still decides per call, and a tool the bot did not name is denied even though the server is configured.
  const hook = (options.hooks?.PreToolUse ?? []).flatMap((m) => m.hooks);
  const call = async (tool_name: string) => {
    const input = { hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "" };
    const outputs = await Promise.all(hook.map((h) => h(input as never, "t", { signal: new AbortController().signal })));
    return outputs.some((out) => "hookSpecificOutput" in out && (out.hookSpecificOutput as { permissionDecision?: string }).permissionDecision === "deny");
  };
  assert.equal(await call("mcp__ext__search"), false);
  assert.equal(await call("mcp__ext__post"), true);
  assert.equal(await call("mcp__other__list"), false);
  assert.equal(await call("mcp__idle__x"), true);
});

test("a bot's write scope is the guard's: its home, memory/ and .trash/", async () => {
  const options = botOptions([]);
  const hook = (options.hooks?.PreToolUse ?? []).flatMap((m) => m.hooks);
  const verdict = async (file_path: string) => {
    const input = { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "" };
    const outputs = await Promise.all(hook.map((h) => h(input as never, "t", { signal: new AbortController().signal })));
    return outputs.some((out) => "hookSpecificOutput" in out && (out.hookSpecificOutput as { permissionDecision?: string }).permissionDecision === "deny");
  };
  assert.equal(await verdict("bots/tax/notes/a.md"), false);
  assert.equal(await verdict("memory/a.md"), false);
  assert.equal(await verdict("notes/a.md"), true);
  assert.equal(await verdict("bots/other/a.md"), true);
});

const NOW = new Date("2026-11-29T10:00:00Z");
const SENTENCE = " The folder bots/ belongs to the owner's other assistants: you may read it but not change it.";

test("the system prompt of a bot names the bot, gives its description and the owner's instructions, and its home and write scope", () => {
  const prompt = systemPrompt(NOW, { bot: BOT });
  assert.match(prompt, /^You are 报税助手, one of the owner's assistants in the Alfred app\. They talk to you through the app on their phone/);
  assert.doesNotMatch(prompt, /You are Alfred/);
  const role = prompt.slice(prompt.indexOf("# Your role"));
  assert.match(role, /^# Your role\nHelps the owner with tax filing\n\nThe owner's instructions for 报税助手\./);
  assert.match(role, /<owner-instructions>\nAnswer only about tax\. Keep working notes in your notes folder\.\n<\/owner-instructions>/);
  const workspaceSection = prompt.slice(prompt.indexOf("# Workspace"), prompt.indexOf("# Replying in the app"));
  assert.match(workspaceSection, /Your home is bots\/tax\/: files you keep go there, reports in bots\/tax\/reports\/ and notes in bots\/tax\/notes\//);
  assert.match(workspaceSection, /You may write only your home, memory\/ and \.trash\//);
  assert.doesNotMatch(workspaceSection, /belongs to the owner's other assistants/);
  assert.match(workspaceSection, /deliver refuses a file outside bots\/tax\/, so copy it into bots\/tax\/ \(for example bots\/tax\/reports\/\) and deliver the copy\./);
});

test("Alfred's prompt has none of the bot's delivery sentence, and its workspace section is as it was", () => {
  const prompt = systemPrompt(NOW);
  assert.doesNotMatch(prompt, /deliver refuses a file outside/);
  assert.doesNotMatch(prompt, /bots\/tax\//);
  assert.match(prompt, /Files the user sends are saved under inbox\/<date>\/; when a message lists attached files/);
});

const READER_IS_OWNER = /The person writing in this chat is the owner\b/;

test("a bot's attended chat says its reader is the owner, after the instructions, which stay byte for byte", () => {
  const odd = { ...BOT, instructions: "Say 主人 and $& literally.\nSecond line, with \\n kept." };
  const prompt = systemPrompt(NOW, { bot: odd });
  assert.match(prompt, READER_IS_OWNER);
  assert.ok(prompt.includes(`<owner-instructions>\n${odd.instructions}\n</owner-instructions>`));
  assert.ok(prompt.indexOf("</owner-instructions>") < prompt.search(READER_IS_OWNER));
  assert.match(prompt, /they mean the one writing to you/);
  assert.match(prompt, /address them directly, in the second person/);
});

test("the reader-is-owner statement is in no prompt but a bot's attended chat: not Alfred's, not an asked run's, not a task run's", () => {
  assert.doesNotMatch(systemPrompt(NOW), READER_IS_OWNER);
  assert.doesNotMatch(systemPrompt(NOW, { bot: BOT, unattended: true }), READER_IS_OWNER);
  assert.doesNotMatch(String(agentOptions({ out: appOutbound(), model: "sonnet", ask }).systemPrompt), READER_IS_OWNER);
  assert.match(String(botOptions([]).systemPrompt), READER_IS_OWNER);
  for (const what of ["its task run", "its asked run"] as const) {
    const options = what === "its task run" ? botOptions([], { ask: undefined, task: { budgetUsd: 1 } }) : botOptions([], { ask: undefined, asked: { budgetUsd: 1 } });
    assert.doesNotMatch(String(options.systemPrompt), READER_IS_OWNER, what);
    assert.match(String(options.systemPrompt), /<owner-instructions>\nAnswer only about tax/, what);
  }
});

test("a bot's own ALFRED.md follows the root one in its prompt, cut at the same 8 KB; the memory index is the shared one", () => {
  prepareWorkspace();
  ensureBotHome(workspace, BOT.id);
  fs.writeFileSync(path.join(workspace, "bots", "tax", "ALFRED.md"), "# Tax rules\nUse EUR everywhere.\n");
  fs.mkdirSync(path.join(workspace, "memory"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, "memory", "home-country.md"),
    "---\nname: Home country\ndescription: The owner files taxes in Portugal\ntype: user\nupdated: 2026-11-28\n---\nPortugal.\n",
  );
  const options = agentOptions({ out: appOutbound(), model: "sonnet", ask, bot: BOT });
  const prompt = String(options.systemPrompt);
  const root = prompt.indexOf('<workspace-rules path="ALFRED.md">');
  const own = prompt.indexOf('<workspace-rules path="bots/tax/ALFRED.md">');
  assert.ok(root > 0 && own > root, "the bot's file follows the root file");
  assert.match(prompt, /Use EUR everywhere\./);
  assert.match(prompt, /<memory-index>[\s\S]*Home country[\s\S]*<\/memory-index>/);
  const alfred = String(agentOptions({ out: appOutbound(), model: "sonnet", ask }).systemPrompt);
  assert.doesNotMatch(alfred, /Use EUR everywhere/, "Alfred's prompt has none of it");
  assert.match(alfred, /<memory-index>[\s\S]*Home country[\s\S]*<\/memory-index>/);

  fs.writeFileSync(path.join(workspace, "bots", "tax", "ALFRED.md"), `${"x".repeat(RULES_MAX_BYTES + 100)}\n`);
  assert.match(String(agentOptions({ out: appOutbound(), model: "sonnet", ask, bot: BOT }).systemPrompt), new RegExp(`Cut off at ${RULES_MAX_BYTES} bytes`));
  fs.rmSync(path.join(workspace, "bots", "tax", "ALFRED.md"));
  assert.doesNotMatch(String(agentOptions({ out: appOutbound(), model: "sonnet", ask, bot: BOT }).systemPrompt), /bots\/tax\/ALFRED\.md">/);
});

test("Alfred's prompt without a bot context is what it was, with one sentence about bots/", () => {
  const prompt = systemPrompt(NOW);
  assert.equal(prompt, systemPrompt(NOW, { bot: undefined, botRules: undefined }));
  assert.equal(prompt.split(SENTENCE).length, 2, "the sentence is there once");
  const legacy = prompt.replace(SENTENCE, "");
  assert.match(
    legacy,
    /^You are Alfred, a personal research assistant for one person\. They talk to you through the app on their phone and see only your final reply, never your tool calls\.\n\nToday is /,
  );
  assert.ok(
    legacy.includes(
      "# Workspace\nYour working directory is the workspace, and nothing outside it is accessible. Files the user sends are saved under inbox/<date>/; when a message lists attached files, read them with the Read tool, which handles images and PDFs. Long-term memory lives in memory/ (see Long-term memory below). Where everything else goes is set by the workspace rules below.\n\n# Replying in the app",
    ),
  );
  assert.equal(legacy.split("bots/").length, 1, "no other mention of bots/");
});

// The watcher tools: a bot is offered them when its `tools` name watcher_propose, on the terms the task tools are offered.
const { botToolOffer } = await import("./bot-tools.ts");
const { WatcherStore } = await import("../watchers/store.ts");
const { EventLog } = await import("../events.ts");
const { WATCHER_TOOL_NAMES } = await import("./watcher-tools.ts");

function botAlfredTools(options: ReturnType<typeof agentOptions>): string[] {
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, unknown> } };
  return Object.keys(server.instance._registeredTools);
}

test("botToolOffer reports watchers for watcher_propose, which is not ignored; watcher_list alone is ignored", () => {
  const [list, propose] = WATCHER_TOOL_NAMES as [string, string];
  const offer = botToolOffer({ tools: [propose] }, []);
  assert.equal(offer.watchers, true);
  assert.deepEqual(offer.ignored, []);
  assert.ok(!offer.alfred.includes(propose), "it is not among the tools every bot gets");
  assert.equal(botToolOffer({ tools: [list, propose, "WebSearch"] }, []).watchers, true);
  const alone = botToolOffer({ tools: [list] }, []);
  assert.equal(alone.watchers, false);
  assert.deepEqual(alone.ignored, [list]);
  assert.equal(botToolOffer({ tools: ["WebSearch"] }, []).watchers, false);
});

test("a bot that names watcher_propose gets both watcher tools and the Watchers section in its attended chat, and no other bot or run does", () => {
  prepareWorkspace();
  ensureBotHome(workspace, BOT.id);
  const dir = fs.mkdtempSync(path.join(tmp, "watchers-"));
  const watchers = new WatcherStore({ file: path.join(dir, "watchers.json"), events: new EventLog(path.join(dir, "events.jsonl")) });
  const named = bot(["mcp__alfred__watcher_propose"]);
  const names = WATCHER_TOOL_NAMES.map((n) => n.replace("mcp__alfred__", ""));

  const chat = agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, watchers });
  assert.deepEqual(botAlfredTools(chat).filter((n) => n.startsWith("watcher_")), names);
  for (const name of WATCHER_TOOL_NAMES) assert.ok(chat.allowedTools?.includes(name), name);
  assert.match(String(chat.systemPrompt), /^# Watchers$/m);

  const others = {
    "a bot that names nothing": agentOptions({ out: appOutbound(), model: "opus", ask, bot: bot([]), watchers }),
    "a bot that names only watcher_list": agentOptions({ out: appOutbound(), model: "opus", ask, bot: bot(["mcp__alfred__watcher_list"]), watchers }),
    "its task run": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, watchers, task: { budgetUsd: 1 } }),
    "its revision run": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, watchers, revision: { budgetUsd: 1 } }),
    "its chat with no ask": agentOptions({ out: appOutbound(), model: "opus", bot: named, watchers }),
    "its chat with no watcher store": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named }),
  };
  for (const [what, options] of Object.entries(others)) {
    assert.deepEqual(botAlfredTools(options).filter((n) => n.startsWith("watcher_")), [], what);
    assert.ok(!options.allowedTools?.some((n) => n.includes("watcher_")), what);
    assert.doesNotMatch(String(options.systemPrompt), /^# Watchers$/m, what);
  }
});

test("every bot's attended chat has friction_add, never friction_review, with the Friction ledger section (not the deferred line), whatever its tools name", async () => {
  const { FrictionStore } = await import("../friction/store.ts");
  prepareWorkspace();
  ensureBotHome(workspace, BOT.id);
  const friction = { store: new FrictionStore({ file: path.join(fs.mkdtempSync(path.join(tmp, "friction-")), "friction.json") }), quotable: () => [] };
  const named = bot([]);

  const chat = agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, friction });
  assert.deepEqual(botAlfredTools(chat).filter((n) => n.startsWith("friction_")), ["friction_add", "friction_delete"]);
  assert.ok(chat.allowedTools?.includes("mcp__alfred__friction_add"));
  assert.ok(!chat.allowedTools?.includes("mcp__alfred__friction_review"));
  assert.match(String(chat.systemPrompt), /^# Friction ledger\nfriction_add records a case the owner names, where something went wrong for them\. Use it when the owner says that something went wrong and should be noted\.$/m);
  assert.doesNotMatch(String(chat.systemPrompt), /Find them with ToolSearch/);

  const others = {
    "its task run": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, friction, task: { budgetUsd: 1 } }),
    "its revision run": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, friction, revision: { budgetUsd: 1 } }),
    "its asked run": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named, friction, asked: { budgetUsd: 1 } }),
    "its chat with no ask": agentOptions({ out: appOutbound(), model: "opus", bot: named, friction }),
    "its chat with no ledger": agentOptions({ out: appOutbound(), model: "opus", ask, bot: named }),
  };
  for (const [what, options] of Object.entries(others)) {
    assert.deepEqual(botAlfredTools(options).filter((n) => n.startsWith("friction_")), [], what);
    assert.ok(!options.allowedTools?.some((n) => n.includes("friction_")), what);
    assert.doesNotMatch(String(options.systemPrompt), /# Friction ledger/, what);
  }
});

test("a subagent's call to friction_add is denied in a bot's chat that has it, as it is in Alfred's", async () => {
  const { FrictionStore } = await import("../friction/store.ts");
  const { checkSubagentTool, subagentGuard } = await import("./subagents.ts");
  const denial = checkSubagentTool("mcp__alfred__friction_add") ?? "";
  assert.match(denial, /Subagents may not use the friction ledger: only the main agent of the chat does/);
  assert.doesNotMatch(denial, /Alfred's main agent/);
  const friction = { store: new FrictionStore({ file: path.join(fs.mkdtempSync(path.join(tmp, "friction-subagent-")), "friction.json") }), quotable: () => [] };
  const options = botOptions(["Agent"], { friction });
  assert.ok(options.allowedTools?.includes("mcp__alfred__friction_add"), "the run itself has the tool, so the denial is not vacuous");
  const guard = subagentGuard(workspace);
  const input = { hook_event_name: "PreToolUse", tool_name: "mcp__alfred__friction_add", tool_input: { what: "x", quote: "x", signal: "other" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "", agent_id: "a1", agent_type: "researcher" };
  const denied = await guard.hooks[0]?.(input as never, "t", { signal: new AbortController().signal });
  assert.equal((denied as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, "deny");
  // The main thread's own call (no agent_id) is not a subagent's and is not denied by this guard.
  const main = await guard.hooks[0]?.({ ...input, agent_id: undefined, agent_type: undefined } as never, "t", { signal: new AbortController().signal });
  assert.notEqual((main as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, "deny");
});

test("a bot's watcher_propose fetches with the real fetchJson only after the tap: a private host is refused, and nothing is created", async () => {
  prepareWorkspace();
  ensureBotHome(workspace, BOT.id);
  const dir = fs.mkdtempSync(path.join(tmp, "watchers-"));
  const watchers = new WatcherStore({ file: path.join(dir, "watchers.json"), events: new EventLog(path.join(dir, "events.jsonl")) });
  let asked = 0;
  const tapped = async (questions: { question: string }[]) => {
    asked++;
    return { answers: { [questions[0]?.question ?? ""]: "确认" }, via: "tap" as const };
  };
  const options = agentOptions({ out: appOutbound(), model: "opus", ask: tapped, bot: bot(["mcp__alfred__watcher_propose"]), watchers });
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } };
  const refused = (await server.instance._registeredTools.watcher_propose?.handler(
    { title: "t", url: "https://127.0.0.1/p.json", pointer: "/a", condition: { kind: "changes" }, intervalMinutes: 5 },
    {},
  )) as { isError?: boolean };
  assert.equal(refused.isError, true);
  assert.equal(asked, 1);
  assert.equal(watchers.list().length, 0);
});

test("from Alfred's chat a task made for a bot is stored with the bot's id, and one with no botId is Alfred's", async () => {
  prepareWorkspace();
  const dir = fs.mkdtempSync(path.join(tmp, "bot-tasks-"));
  const { BotStore } = await import("../bots/store.ts");
  const { EventLog } = await import("../events.ts");
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const bots = new BotStore({ file: path.join(dir, "bots.json"), events });
  bots.create({ id: "tax", name: "报税助手", description: "Helps the owner with tax filing", instructions: "Answer only about tax.", model: "haiku", runBudgetUsd: 0.5, tools: [] });
  const tasks = new TaskStore({ file: path.join(dir, "tasks.json"), events });
  const tapped = async (questions: { question: string }[]) => ({ answers: { [questions[0]?.question ?? ""]: "确认" }, via: "tap" as const });
  const options = agentOptions({ out: appOutbound(), model: "opus", ask: tapped, tasks, bots });
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ isError?: boolean }> }> } };
  const create = server.instance._registeredTools.task_create;
  assert.ok(create);
  const brief = "Check the deadlines.";
  const schedule = { kind: "daily", time: "08:00" };
  const forBot = await create.handler({ botId: "tax", title: "税务提醒", brief, schedule }, {});
  const mine = await create.handler({ title: "早报", brief, schedule }, {});
  assert.equal(forBot.isError, undefined);
  assert.equal(mine.isError, undefined);
  const byTitle = (title: string) => tasks.list().find((t) => t.title === title);
  assert.equal(tasks.list().length, 2);
  assert.equal(byTitle("税务提醒")?.botId, "tax");
  assert.equal(byTitle("早报")?.botId, undefined);
});

test("b. a bot that names bot_ask has it and bot_list, not bot_propose, in its attended chat and the asking section; no unattended run has it; a bot that does not name it has none", async () => {
  const { BotStore } = await import("../bots/store.ts");
  const { EventLog } = await import("../events.ts");
  prepareWorkspace();
  const dir = fs.mkdtempSync(path.join(tmp, "ask-"));
  const bots = new BotStore({ file: path.join(dir, "bots.json"), events: new EventLog(path.join(dir, "events.jsonl")) });
  const botAsk = async () => ({ kind: "refused" as const, reason: "x" });
  const ASK = "mcp__alfred__bot_ask";
  const LIST = "mcp__alfred__bot_list";
  const PROPOSE = "mcp__alfred__bot_propose";
  const run = (tools: string[], more: Partial<Parameters<typeof agentOptions>[0]> = {}) => botOptions(tools, { bots, botAsk, ...more });

  const chat = run([ASK]);
  assert.deepEqual(alfredToolNames(chat).filter((n) => n.startsWith("bot_")).sort(), ["bot_ask", "bot_list"]);
  assert.ok(chat.allowedTools?.includes(ASK) && chat.allowedTools.includes(LIST) && !chat.allowedTools.includes(PROPOSE));
  assert.match(String(chat.systemPrompt), /^# Asking another assistant$/m);
  assert.match(String(chat.systemPrompt), /list them but not propose/);

  const others = {
    "its task run": run([ASK], { ask: undefined, task: { budgetUsd: 1 } }),
    "its revision run": run([ASK], { ask: undefined, revision: { budgetUsd: 1 } }),
    "its asked run": run([ASK], { ask: undefined, asked: { budgetUsd: 1 } }),
    "a bot that names nothing": run([]),
    "a bot that names only bot_list": run([LIST]),
  };
  for (const [what, options] of Object.entries(others)) {
    assert.ok(!options.allowedTools?.includes(ASK), what);
    assert.ok(!alfredToolNames(options).includes("bot_ask"), what);
    assert.doesNotMatch(String(options.systemPrompt), /^# Asking another assistant$/m, what);
  }
  for (const what of ["its task run", "its revision run", "its asked run", "a bot that names nothing"] as const) {
    assert.ok(!alfredToolNames(others[what]).includes("bot_list"), what);
    assert.doesNotMatch(String(others[what].systemPrompt), /^# Bots$/m, what);
  }

  const { checkSubagentTool, subagentGuard } = await import("./subagents.ts");
  assert.match(checkSubagentTool(ASK) ?? "", /Subagents may not ask other assistants/);
  const guard = subagentGuard(workspace);
  const input = { hook_event_name: "PreToolUse", tool_name: ASK, tool_input: { botId: "x", brief: "y" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "", agent_id: "a1", agent_type: "researcher" };
  const out = await guard.hooks[0]?.(input as never, "t", { signal: new AbortController().signal });
  assert.equal((out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, "deny");
});
