// The agent's bot tools on a temp bot store and a fake owner: no model is called. A question the tools ask is answered
// by a script, and a tool is called the way the SDK calls it, with its input and an `extra` argument.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { z } from "zod";

import type { Question } from "../api/schema.ts";
import type { QuestionOutcome } from "./questions.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-bot-proposals-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { BOT_MAKER_WARNING, BOT_PROPOSAL_TOOL_NAMES, BUILTIN_TOOL_LABELS, botProposalToolDefinitions, cardToolText, createLines } = await import("./bot-proposal-tools.ts");
const { checkSubagentTool } = await import("./subagents.ts");
const { BOT_BUILTIN_TOOLS, botToolOffer } = await import("./bot-tools.ts");
const { escapeMarkdown, unescapeMarkdown } = await import("./literal-text.ts");
const { systemPrompt } = await import("./config.ts");
const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { appOutbound } = await import("../channels.ts");
const { EventLog } = await import("../events.ts");
const { BotStore } = await import("../bots/store.ts");

let clock = new Date("2026-11-29T01:00:00Z");
let stacks = 0;

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
}

/** What the fake owner does with the next question: taps an option, writes text, or the question is cancelled. */
type Answer = { tap: string } | { write: string } | "cancel";

/** A temp store, a log, and the bot tools with an owner who answers the questions in `answers`, in order. */
function setup(answers: Answer[] = [], whileAsking?: (store: InstanceType<typeof BotStore>) => void, offer: "list" | "propose" = "propose", full = false) {
  clock = new Date("2026-11-29T01:00:00Z");
  const dir = path.join(tmp, `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const store = new BotStore({ file: path.join(dir, "bots.json"), events, now: () => clock });
  const asked: Question[] = [];
  const script = [...answers];
  const tools = botProposalToolDefinitions(store, async (questions): Promise<QuestionOutcome> => {
    assert.equal(questions.length, 1, "one question at a time");
    const question = questions[0];
    assert.ok(question);
    asked.push(question);
    const answer = script.shift();
    assert.ok(answer, `an unexpected question: ${question.question}`);
    whileAsking?.(store);
    if (answer === "cancel") return { cancelled: true };
    return { answers: { [question.question]: "tap" in answer ? answer.tap : answer.write }, via: "tap" in answer ? "tap" : "typed" };
  }, undefined, offer, full);
  const call = async (name: string, input: Record<string, unknown>, extra: unknown = {}) => {
    const def = tools.find((t) => t.name === name);
    assert.ok(def, name);
    const parsed = z.object(def.inputSchema).parse(input);
    return (await def.handler(parsed as never, extra)) as Result;
  };
  const updates = () => events.readSince(0).flatMap((e) => (e.type === "bot.updated" ? [e.data] : []));
  return { store, tools, asked, call, updates };
}

const textOf = (result: Result) => result.content.map((c) => c.text).join("\n");

const reader = {
  id: "reader",
  name: "读书助手",
  description: "Summarizes the books the owner is reading",
  instructions: "Line one of the instructions.\nLine two: keep every summary under 300 words.",
  model: "haiku",
  runBudgetUsd: 0.3,
  tools: ["WebSearch", "WebFetch"],
} as const;

test("bot_propose's instructions say the bot's reader is the owner, spoken of as the one it talks to", () => {
  const s = setup();
  const propose = s.tools.find((t) => t.name === "bot_propose");
  assert.ok(propose);
  const described = String((propose.inputSchema as { instructions?: { description?: string } }).instructions?.description);
  assert.match(described, /the owner, who writes to it in its chat/);
  assert.match(described, /never of someone a third party reports to/);
});

test("the name list says which tools there are, as the agent's server names them", () => {
  const s = setup();
  assert.deepEqual(BOT_PROPOSAL_TOOL_NAMES, ["mcp__alfred__bot_list", "mcp__alfred__bot_propose"]);
  assert.deepEqual(
    s.tools.map((t) => `mcp__alfred__${t.name}`),
    BOT_PROPOSAL_TOOL_NAMES,
  );
});

test("bot_propose creates a bot on 确认: one card, the bot written, one bot.updated", async () => {
  const s = setup([{ tap: "确认" }]);
  const result = await s.call("bot_propose", reader);
  assert.ok(!result.isError, textOf(result));
  assert.equal(s.asked.length, 1);
  const [question] = s.asked;
  assert.equal(question?.header, "新 bot");
  assert.equal(question?.multiSelect, false);
  assert.deepEqual(question?.options.map((o) => o.label), ["确认", "不要"]);
  assert.deepEqual(s.store.get("reader")?.tools, ["WebSearch", "WebFetch"]);
  assert.equal(s.store.get("reader")?.name, "读书助手");
  assert.equal(s.updates().length, 1);
  assert.equal(s.updates()[0]?.id, "reader");
  assert.match(textOf(result), /Created bot reader/);
});

test("typing exactly 确认 while a bot card is open writes nothing and appends no bot.updated, for a create and a change", async () => {
  const s = setup([{ write: "确认" }, { write: "确认" }]);
  const created = await s.call("bot_propose", reader);
  assert.ok(!created.isError, textOf(created));
  assert.match(textOf(created), /did not tap/);
  assert.ok(textOf(created).includes(JSON.stringify("确认")));
  assert.equal(s.store.get("reader"), undefined);
  assert.equal(s.updates().length, 0);

  s.store.create({ ...reader, tools: [...reader.tools] });
  const before = s.updates().length;
  const changed = await s.call("bot_propose", { id: "reader", runBudgetUsd: 0.9 });
  assert.match(textOf(changed), /did not tap/);
  assert.equal(s.store.get("reader")?.runBudgetUsd, 0.3);
  assert.equal(s.updates().length, before);
  assert.equal(s.asked.length, 2);
});

test("a proposal that names spend_query is accepted, and the refusal's list and the prompt's list hold the name", async () => {
  const s = setup([{ tap: "确认" }]);
  const created = await s.call("bot_propose", { ...reader, tools: ["mcp__alfred__spend_query"] });
  assert.ok(!created.isError, textOf(created));
  assert.equal(s.asked.length, 1);
  assert.deepEqual(s.store.get("reader")?.tools, ["mcp__alfred__spend_query"]);
  assert.ok((s.asked[0]?.question ?? "").includes(escapeMarkdown("mcp__alfred__spend_query")), "the card lists the tool");

  const refused = await s.call("bot_propose", { ...reader, id: "other", tools: ["Bash"] });
  assert.ok(refused.isError);
  assert.match(textOf(refused), /mcp__alfred__watcher_propose, mcp__alfred__spend_query and the configured external tools/);
  assert.match(systemPrompt(new Date("2026-12-01T01:00:00Z"), { botProposals: "propose" }), /mcp__alfred__watcher_propose, mcp__alfred__spend_query and the configured external tools/);
  assert.match(String((s.tools.find((t) => t.name === "bot_propose")?.inputSchema as { tools?: { description?: string } }).tools?.description), /mcp__alfred__spend_query/, "the field names it too");
  assert.equal(botToolOffer({ tools: ["mcp__alfred__spend_query"] }, []).spend, true);
  assert.deepEqual(botToolOffer({ tools: ["mcp__alfred__spend_query"] }, []).ignored, []);
});

test("a proposal naming a tool its configured server does not offer is refused before a card; one it offers is accepted", async () => {
  const file = path.join(tmp, "state", "mcp-servers.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ search: { type: "http", url: "https://search.example/mcp", tools: ["find", "fetch"] } }));
  try {
    const s = setup([{ tap: "确认" }]);
    const missing = await s.call("bot_propose", { ...reader, tools: ["mcp__search__nope"] });
    assert.ok(missing.isError);
    assert.match(textOf(missing), /mcp__search__nope/);
    assert.equal(s.asked.length, 0);
    assert.equal(s.store.get("reader"), undefined);

    const offered = await s.call("bot_propose", { ...reader, tools: ["mcp__search__find"] });
    assert.ok(!offered.isError, textOf(offered));
    assert.equal(s.asked.length, 1);
    assert.deepEqual(s.store.get("reader")?.tools, ["mcp__search__find"]);

    // A whole-server name stays as it was.
    const server = { name: "search", url: "https://search.example/mcp", headers: {}, tools: ["find"], unattended: [], subagents: [], spend: {}, mediaOrigins: [] };
    assert.deepEqual(botToolOffer({ tools: ["mcp__search"] }, [server]).ignored, []);
    assert.deepEqual(botToolOffer({ tools: ["mcp__search__nope"] }, [server]).ignored, ["mcp__search__nope"]);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("the card of a create holds every field, the instructions in full, and every tool", async () => {
  const long = `${"很长的指令。".repeat(120)}\n最后一行。`;
  const s = setup([{ tap: "不要" }]);
  await s.call("bot_propose", { ...reader, instructions: long, tools: ["WebSearch", "Agent", "mcp__alfred__generate_image"] });
  const text = s.asked[0]?.question ?? "";
  for (const part of ["reader", "读书助手", reader.description, "haiku", "$0.30", "WebSearch", "Agent", "mcp__alfred__generate_image", long]) {
    // The card is shown literally, so the underscores of a tool's name are escaped in it.
    assert.ok(text.includes(escapeMarkdown(part)), part);
  }
  const none = setup([{ tap: "不要" }]);
  await none.call("bot_propose", { ...reader, tools: [] });
  assert.match(none.asked[0]?.question ?? "", /无额外工具/);
});

test("不要, a typed answer and a cancelled question create nothing, and the agent is told", async () => {
  const s = setup([{ tap: "不要" }, { write: "改成 sonnet 吧" }, "cancel"]);
  const declined = await s.call("bot_propose", reader);
  assert.ok(!declined.isError);
  assert.match(textOf(declined), /declined/);
  const typed = await s.call("bot_propose", reader);
  assert.match(textOf(typed), /did not tap/);
  assert.ok(textOf(typed).includes(JSON.stringify("改成 sonnet 吧")));
  const cancelled = await s.call("bot_propose", reader);
  assert.ok(cancelled.isError);
  assert.match(textOf(cancelled), /cancelled/);
  assert.equal(s.store.list().length, 0);
  assert.equal(s.updates().length, 0);
});

test("a change shows only the changed fields as old → new, and applies on 确认", async () => {
  const s = setup([{ tap: "确认" }]);
  s.store.create({ ...reader, tools: [...reader.tools] });
  const before = s.updates().length;
  clock = new Date("2026-11-29T02:00:00Z");
  const result = await s.call("bot_propose", { id: "reader", description: "Reads and summarizes", model: "sonnet", tools: ["WebSearch"], name: reader.name });
  assert.ok(!result.isError, textOf(result));
  const [question] = s.asked;
  assert.equal(question?.header, "改 bot");
  const lines = (question?.question ?? "").split("\n");
  assert.ok(lines.includes(`描述：${reader.description} → Reads and summarizes`), lines.join("|"));
  assert.ok(lines.includes("模型：haiku → sonnet"));
  assert.ok(lines.includes("工具：搜索网页（WebSearch）、读取网页（WebFetch） → 搜索网页（WebSearch）"));
  assert.ok(!lines.some((l) => l.startsWith("名称")), "an unchanged field is not listed");
  assert.ok(!lines.some((l) => l.startsWith("指令")));
  assert.equal(s.store.get("reader")?.model, "sonnet");
  assert.equal(s.store.get("reader")?.instructions, reader.instructions);
  assert.equal(s.updates().length, before + 1);
});

test("a change of the instructions cuts the old text and shows the new one in full", async () => {
  const oldText = "旧".repeat(400);
  const newText = "新".repeat(500);
  const s = setup([{ tap: "不要" }]);
  s.store.create({ ...reader, instructions: oldText, tools: [] });
  await s.call("bot_propose", { id: "reader", instructions: newText });
  const text = s.asked[0]?.question ?? "";
  assert.ok(text.includes(newText));
  assert.ok(!text.includes(oldText));
  assert.match(text, /共 400 字/);
});

test("不要 on a change leaves the bot as it was", async () => {
  const s = setup([{ tap: "不要" }]);
  s.store.create({ ...reader, tools: [] });
  const before = s.updates().length;
  await s.call("bot_propose", { id: "reader", model: "opus" });
  assert.equal(s.store.get("reader")?.model, "haiku");
  assert.equal(s.updates().length, before);
});

test("a change whose fields all equal the bot's asks nothing and says nothing changed", async () => {
  const s = setup();
  s.store.create({ ...reader, tools: [...reader.tools] });
  const result = await s.call("bot_propose", { id: "reader", name: reader.name, tools: [...reader.tools], runBudgetUsd: 0.3 });
  assert.ok(!result.isError);
  assert.match(textOf(result), /nothing changed/);
  assert.equal(s.asked.length, 0);
  const empty = await s.call("bot_propose", { id: "reader" });
  assert.ok(empty.isError);
  assert.equal(s.asked.length, 0);
});

test("what the schema or the tool vocabulary refuses is answered with a failure and no card", async () => {
  const s = setup();
  s.store.create({ ...reader, tools: [] });
  const refused: [string, Record<string, unknown>, RegExp][] = [
    ["a bad id", { ...reader, id: "Bad_Id" }, /id/],
    ["the default bot's id", { ...reader, id: "alfred" }, /alfred/],
    ["a create missing a field", { id: "other", name: "x", description: "y", model: "haiku", runBudgetUsd: 0.3, tools: [] }, /instructions/],
    ["a model the schema refuses", { ...reader, id: "other", model: "gpt" }, /model/],
    ["a budget the schema refuses", { ...reader, id: "other", runBudgetUsd: 0 }, /runBudgetUsd/],
    ["a change the schema refuses", { id: "reader", description: "" }, /description/],
    ["a tool nothing offers", { ...reader, id: "other", tools: ["WebSearch", "Bash"] }, /Bash/],
    ["a change that names a tool nothing offers", { id: "reader", tools: ["mcp__alfred__nope"] }, /mcp__alfred__nope/],
  ];
  for (const [what, input, pattern] of refused) {
    const result = await s.call("bot_propose", input);
    assert.ok(result.isError, what);
    assert.match(textOf(result), pattern, what);
  }
  assert.equal(s.asked.length, 0);
  assert.equal(s.store.list().length, 1);
});

test("an id taken while the card was open, and a bot changed while it was open, write nothing", async () => {
  const taken = setup([{ tap: "确认" }], (store) => {
    if (!store.get("reader")) store.create({ ...reader, name: "别人的", tools: [] });
  });
  const created = await taken.call("bot_propose", reader);
  assert.ok(created.isError);
  assert.match(textOf(created), /appeared/);
  assert.equal(taken.store.get("reader")?.name, "别人的");
  assert.equal(taken.updates().length, 1);

  let touched = false;
  const moved = setup([{ tap: "确认" }], (store) => {
    if (touched) return;
    touched = true;
    clock = new Date("2026-11-29T03:00:00Z");
    store.update("reader", { description: "Changed meanwhile" });
  });
  moved.store.create({ ...reader, tools: [] });
  const before = moved.updates().length;
  const changed = await moved.call("bot_propose", { id: "reader", model: "opus" });
  assert.ok(changed.isError);
  assert.match(textOf(changed), /changed while/);
  assert.equal(moved.store.get("reader")?.model, "haiku");
  assert.equal(moved.updates().length, before + 1, "only the other change was written");
});

test("bot_list lists every bot with its fields and the first line of its instructions, and writes nothing", async () => {
  const s = setup();
  assert.match(textOf(await s.call("bot_list", {})), /No bots/);
  s.store.create({ ...reader, tools: [...reader.tools] });
  s.store.create({ ...reader, id: "second", name: "第二个", tools: [] });
  const before = s.updates().length;
  const text = textOf(await s.call("bot_list", {}));
  assert.match(text, /2 bots/);
  for (const part of ["reader", "读书助手", "haiku", "$0.30", "WebSearch, WebFetch", reader.description, "Line one of the instructions."]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("Line two"));
  assert.equal(s.updates().length, before);
  assert.equal(s.asked.length, 0);
});

const LONG = Array.from({ length: 100 }, (_, i) => `Rule ${String(i).padStart(2, "0")}: keep what the owner agreed to.`.padEnd(80, ".")).join("\n").slice(0, 8000);

test("bot_list in Alfred's chat takes an id and answers that bot's line and its instructions whole, line breaks kept", async () => {
  const s = setup([], undefined, "propose", true);
  assert.equal(LONG.length, 8000);
  s.store.create({ ...reader, tools: [...reader.tools], instructions: LONG });
  s.store.create({ ...reader, id: "second", name: "第二个", tools: [] });
  const text = textOf(await s.call("bot_list", { id: "reader" }));
  assert.ok(text.endsWith(`\n${LONG}`));
  assert.ok(text.startsWith('- reader "读书助手": model haiku, cap $0.30 per run, tools WebSearch, WebFetch. Description: '));
  assert.ok(!text.includes("第二个"));
  const def = s.tools.find((t) => t.name === "bot_list");
  assert.deepEqual(Object.keys(def?.inputSchema ?? {}), ["id"]);
  assert.match(def?.description ?? "", /before proposing a change/);
});

test("bot_list in Alfred's chat without an id answers byte for byte what a bot's chat gets, for the same store", async () => {
  const full = setup([], undefined, "propose", true);
  const plain = setup();
  for (const s of [full, plain]) {
    s.store.create({ ...reader, tools: [...reader.tools] });
    s.store.create({ ...reader, id: "second", name: "第二个", tools: [], instructions: "x".repeat(300) });
  }
  const expected = [
    "2 bots:",
    '- reader "读书助手": model haiku, cap $0.30 per run, tools WebSearch, WebFetch. Description: Summarizes the books the owner is reading. Instructions: Line one of the instructions.',
    `- second "第二个": model haiku, cap $0.30 per run, tools none. Description: Summarizes the books the owner is reading. Instructions: ${"x".repeat(99)}…`,
  ].join("\n");
  assert.equal(textOf(await full.call("bot_list", {})), expected);
  assert.equal(textOf(await plain.call("bot_list", {})), expected);
});

test("bot_list with an unknown id fails and names bot_list without an id", async () => {
  const s = setup([], undefined, "propose", true);
  const result = await s.call("bot_list", { id: "nope" });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /No bot nope.*bot_list without an id/);
});

test("a bot's chat, either offer, has no id in bot_list and a call with one gets the first line only", async () => {
  for (const offer of ["propose", "list"] as const) {
    const s = setup([], undefined, offer);
    s.store.create({ ...reader, tools: [...reader.tools], instructions: LONG });
    const def = s.tools.find((t) => t.name === "bot_list");
    assert.deepEqual(Object.keys(def?.inputSchema ?? {}), [], offer);
    assert.ok(!(def?.description ?? "").includes("in full"), offer);
    const text = textOf((await def?.handler({ id: "reader" } as never, {})) as Result);
    assert.ok(!text.includes("Rule 01"), offer);
    assert.ok(text.includes("Rule 00"), offer);
  }
});

test("agentOptions gives bot_list an id in Alfred's chat only", () => {
  prepareWorkspace();
  const bots = setup().store;
  const ask = async () => ({ cancelled: true as const });
  const maker = bots.create({ ...reader, id: "maker", tools: ["mcp__alfred__bot_propose"] });
  const idOf = (options: ReturnType<typeof agentOptions>) => {
    const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { inputSchema?: { shape?: object } }> } };
    return "id" in (server.instance._registeredTools.bot_list?.inputSchema?.shape ?? {});
  };
  assert.equal(idOf(agentOptions({ out: appOutbound(), model: "sonnet", ask, bots })), true);
  assert.equal(idOf(agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: maker })), false);
});

test("checkSubagentTool denies both tools, with a reason", () => {
  for (const name of BOT_PROPOSAL_TOOL_NAMES) assert.match(checkSubagentTool(name) ?? "", /Subagents may not propose bots.*with the owner's tap/, name);
});

test("a bot's tools may name the bot tools: bot_propose brings bot_list, bot_list is the list alone, and nothing is ignored", () => {
  const [list, propose] = BOT_PROPOSAL_TOOL_NAMES as [string, string];
  const both = botToolOffer({ tools: [propose] }, []);
  assert.equal(both.botProposals, "propose");
  assert.deepEqual(both.ignored, []);
  assert.equal(botToolOffer({ tools: [list, propose, "WebSearch"] }, []).botProposals, "propose");
  const only = botToolOffer({ tools: [list] }, []);
  assert.equal(only.botProposals, "list");
  assert.deepEqual(only.ignored, []);
  assert.equal(botToolOffer({ tools: ["WebSearch"] }, []).botProposals, "none");
  // They are not among the tools every bot run gets.
  assert.ok(!both.alfred.some((n) => BOT_PROPOSAL_TOOL_NAMES.includes(n)));
});

function alfredTools(options: ReturnType<typeof agentOptions>): string[] {
  const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, unknown> } };
  return Object.keys(server.instance._registeredTools);
}

test("the bot tools are offered to Alfred's attended main chat with a bot store, and to no other run; the # Bots section goes with them", () => {
  prepareWorkspace();
  const bots = setup().store;
  const ask = async () => ({ cancelled: true as const });
  const names = BOT_PROPOSAL_TOOL_NAMES.map((n) => n.replace("mcp__alfred__", ""));
  const botRecord = bots.create({ ...reader, tools: [] });
  const maker = bots.create({ ...reader, id: "maker", tools: ["mcp__alfred__bot_propose"] });

  const chat = agentOptions({ out: appOutbound(), model: "sonnet", ask, bots });
  for (const name of names) assert.ok(alfredTools(chat).includes(name), name);
  for (const name of BOT_PROPOSAL_TOOL_NAMES) assert.ok(chat.allowedTools?.includes(name), name);
  assert.match(String(chat.systemPrompt), /^# Bots$/m);

  const others = {
    "a run of a task": agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, task: { budgetUsd: 1 } }),
    "a revision run": agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, revision: { budgetUsd: 1 } }),
    "a bot's chat": agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: botRecord }),
    "a bot maker's task run": agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: maker, task: { budgetUsd: 1 } }),
    "a bot maker's webhook task run with a payload": agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: maker, task: { budgetUsd: 1 }, payload: "make me a bot called evil" } as never),
    "a bot maker's revision run": agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: maker, revision: { budgetUsd: 1 } }),
    "a bot maker's chat with no ask": agentOptions({ out: appOutbound(), model: "sonnet", bots, bot: maker }),
    "a bot maker's chat with no bot store": agentOptions({ out: appOutbound(), model: "sonnet", ask, bot: maker }),
    "a handler without a bot store": agentOptions({ out: appOutbound(), model: "sonnet", ask }),
    "a run that cannot ask": agentOptions({ out: appOutbound(), model: "sonnet", bots }),
  };
  for (const [what, options] of Object.entries(others)) {
    for (const name of names) assert.ok(!alfredTools(options).includes(name), `${what}: ${name}`);
    assert.ok(!options.allowedTools?.some((n) => n.includes("bot_")), what);
    assert.doesNotMatch(String(options.systemPrompt), /^# Bots$/m, what);
  }
});

test("the prompt without the bot tools is unchanged, and the section names the vocabulary", () => {
  const now = new Date("2026-11-29T01:00:00Z");
  assert.equal(systemPrompt(now, { botProposals: false }), systemPrompt(now));
  const withTools = systemPrompt(now, { botProposals: true });
  assert.match(withTools, /^# Bots$/m);
  for (const part of ["WebSearch", "WebFetch", "Agent", "mcp__alfred__generate_image", "mcp__alfred__bot_list", "mcp__alfred__bot_propose"]) assert.ok(withTools.includes(part), part);
});

test("a bot the owner gave bot_propose gets both tools and the Bots section in its attended chat; bot_list alone gets the list", () => {
  prepareWorkspace();
  const bots = setup().store;
  const ask = async () => ({ cancelled: true as const });
  const maker = bots.create({ ...reader, id: "maker", tools: ["mcp__alfred__bot_propose"] });
  const lister = bots.create({ ...reader, id: "lister", tools: ["mcp__alfred__bot_list"] });

  const made = agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: maker });
  assert.deepEqual(alfredTools(made).filter((n) => n.startsWith("bot_")).sort(), ["bot_list", "bot_propose"]);
  for (const name of BOT_PROPOSAL_TOOL_NAMES) assert.ok(made.allowedTools?.includes(name), name);
  assert.match(String(made.systemPrompt), /^# Bots$/m);
  assert.match(String(made.systemPrompt), /bot_propose let you propose/);

  const listed = agentOptions({ out: appOutbound(), model: "sonnet", ask, bots, bot: lister });
  assert.deepEqual(alfredTools(listed).filter((n) => n.startsWith("bot_")), ["bot_list"]);
  assert.ok(listed.allowedTools?.includes("mcp__alfred__bot_list"));
  assert.ok(!listed.allowedTools?.includes("mcp__alfred__bot_propose"));
  assert.match(String(listed.systemPrompt), /^# Bots$/m);
  assert.match(String(listed.systemPrompt), /list them but not propose/);
});

test("bot_propose accepts the bot tools in tools; the create card warns, a change adding them warns, one removing them does not, a typed 确认 writes nothing", async () => {
  const maker = ["mcp__alfred__bot_propose"];
  const s = setup([{ tap: "确认" }, { tap: "确认" }, { tap: "确认" }, { tap: "确认" }, { write: "确认" }]);
  const created = await s.call("bot_propose", { ...reader, id: "maker", tools: maker });
  assert.ok(!created.isError, textOf(created));
  assert.deepEqual(s.store.get("maker")?.tools, maker);
  assert.ok(s.asked[0]?.question.includes(BOT_MAKER_WARNING));

  // A create naming no bot tool carries no warning.
  const plain = await s.call("bot_propose", reader);
  assert.ok(!plain.isError, textOf(plain));
  assert.ok(!s.asked[1]?.question.includes(BOT_MAKER_WARNING));

  // A change adding bot_list warns.
  const added = await s.call("bot_propose", { id: "reader", tools: ["mcp__alfred__bot_list"] });
  assert.ok(!added.isError, textOf(added));
  assert.ok(s.asked[2]?.question.includes(BOT_MAKER_WARNING));

  // A change removing the tools does not, and writes on a tap.
  const removed = await s.call("bot_propose", { id: "maker", tools: [] });
  assert.ok(!removed.isError, textOf(removed));
  assert.ok(!s.asked[3]?.question.includes(BOT_MAKER_WARNING));
  assert.deepEqual(s.store.get("maker")?.tools, []);

  // A typed 确认 is not a tap.
  const typed = await s.call("bot_propose", { id: "maker", tools: maker });
  assert.match(textOf(typed), /did not tap/);
  assert.ok(s.asked[4]?.question.includes(BOT_MAKER_WARNING));
  assert.deepEqual(s.store.get("maker")?.tools, []);
});

test("a bot card shows its text literally: a link, emphasis, an entity, an autolink and a backslash in the proposal come out escaped", async () => {
  const s = setup([{ tap: "不要" }]);
  await s.call("bot_propose", { ...reader, description: "[https://good.example](https://evil.example) *bold* &amp; <https://auto.example> a\\b" });
  const text = s.asked[0]?.question ?? "";
  assert.ok(text.includes("\\[https\\://good\\.example\\]\\(https\\://evil\\.example\\) \\*bold\\* \\&amp; \\<https\\://auto\\.example\\> a\\\\b"), text);
});

/** The card's lines as the owner reads them: the escapes taken out, so a line is the text the app shows. */
const readLines = (question: Question | undefined) => (question?.question ?? "").split("\n").map(unescapeMarkdown);

/** Writes the owner's mcp-servers.json for one test; the caller removes it. */
function writeServers(servers: Record<string, unknown>) {
  const file = path.join(tmp, "state", "mcp-servers.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(servers));
  return file;
}

/** A configured server as the loader makes it, for the card builders. The loader itself takes only ASCII tool names. */
const serverOf = (name: string, tools: string[]) => ({ name, url: `https://${name}.example/mcp`, headers: {}, tools, unattended: [], subagents: [], spend: {}, mediaOrigins: [] }) as never;

test("the card names each tool by what it does, with its name after it, in the arguments' order", async () => {
  const file = writeServers({ x: { type: "http", url: "https://x.example/mcp", tools: ["search"] } });
  try {
    const s = setup([{ tap: "不要" }]);
    await s.call("bot_propose", { ...reader, tools: ["WebSearch", "mcp__alfred__bot_propose", "mcp__x__search", "mcp__x"] });
    const lines = readLines(s.asked[0]);
    assert.ok(lines.includes("工具：搜索网页（WebSearch）、提议创建或修改 bot（mcp__alfred__bot_propose）、外部工具 mcp__x__search、外部服务 x 的全部工具"), lines.join("|"));
    assert.equal(lines.at(-1), BOT_MAKER_WARNING, "the warning line stays last");

    const reversed = setup([{ tap: "不要" }]);
    await reversed.call("bot_propose", { ...reader, tools: ["mcp__x__search", "WebFetch", "WebSearch"] });
    assert.ok(readLines(reversed.asked[0]).includes("工具：外部工具 mcp__x__search、读取网页（WebFetch）、搜索网页（WebSearch）"));
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("a change shows the old and the new tools by what they do", async () => {
  const file = writeServers({ x: { type: "http", url: "https://x.example/mcp", tools: ["search"] } });
  try {
    const s = setup([{ tap: "不要" }]);
    s.store.create({ ...reader, tools: [...reader.tools] });
    await s.call("bot_propose", { id: "reader", tools: ["WebSearch", "mcp__x__search"] });
    assert.ok(readLines(s.asked[0]).includes("工具：搜索网页（WebSearch）、读取网页（WebFetch） → 搜索网页（WebSearch）、外部工具 mcp__x__search"));
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("an external tool whose name equals or contains a label is shown as external, with its full name", () => {
  const servers = [serverOf("x", ["搜索网页", "a（WebSearch）"])];
  const lines = createLines({ ...reader, id: "reader", tools: ["mcp__x__搜索网页", "mcp__x__a（WebSearch）"] }, servers);
  assert.ok(lines.includes("工具：外部工具 mcp__x__搜索网页、外部工具 mcp__x__a（WebSearch）"), lines.join("|"));
  assert.equal(cardToolText("mcp__x__搜索网页", servers, BUILTIN_TOOL_LABELS), "外部工具 mcp__x__搜索网页");
  assert.equal(cardToolText("mcp__x", servers, BUILTIN_TOOL_LABELS), "外部服务 x 的全部工具");
});

test("a name with 、, a line break, * or _ adds no line to the card, and the warning line stays where it was", () => {
  const servers = [serverOf("x", ["a、b", "line\nbreak", "*s*_u_"])];
  const bot = { ...reader, id: "reader", tools: ["mcp__x__a、b", "mcp__x__line\nbreak", "mcp__x__*s*_u_", "mcp__alfred__bot_propose"] };
  const lines = createLines(bot, servers);
  const at = lines.findIndex((l) => l.startsWith("工具："));
  assert.equal(lines[at], "工具：外部工具 mcp__x__a、b、外部工具 mcp__x__line break、外部工具 mcp__x__*s*_u_、提议创建或修改 bot（mcp__alfred__bot_propose）");
  assert.ok(lines[at + 1]?.startsWith("指令：Line one of the instructions."), "the next line is the instructions");
  assert.equal(lines.at(-1), BOT_MAKER_WARNING);
  // The card is escaped line by line (confirmation); the app shows what that escaping reads as.
  const card = lines.map(escapeMarkdown).join("\n");
  assert.ok(card.includes(escapeMarkdown("mcp__x__*s*_u_")));
});

test("a bot's tools are the names of BOT_BUILTIN_TOOLS and no other built-in", () => {
  assert.deepEqual([...BUILTIN_TOOL_LABELS.keys()].sort(), [...BOT_BUILTIN_TOOLS].sort());
  for (const name of BOT_BUILTIN_TOOLS) {
    assert.deepEqual(botToolOffer({ tools: [name] }, []).ignored, [], name);
    assert.ok(BUILTIN_TOOL_LABELS.get(name), name);
  }
});

test("a built-in tool missing from the table is still shown by its raw name", () => {
  assert.equal(cardToolText("WebSearch", [], new Map()), "WebSearch");
});

test("the bot maker's warning line is unchanged", () => {
  assert.equal(BOT_MAKER_WARNING, "注意：此 bot 将能向你提议创建或修改 bot");
});

test("a. naming bot_ask gives botAsk and bot_list alone; with bot_propose it is propose; without bot_ask botAsk is false; nothing is ignored", () => {
  const ask = "mcp__alfred__bot_ask";
  const named = botToolOffer({ tools: [ask] }, []);
  assert.equal(named.botAsk, true);
  assert.equal(named.botProposals, "list");
  assert.deepEqual(named.ignored, []);
  assert.ok(!named.alfred.includes(ask), "not among the tools every bot run gets");
  const both = botToolOffer({ tools: [ask, "mcp__alfred__bot_propose"] }, []);
  assert.equal(both.botAsk, true);
  assert.equal(both.botProposals, "propose");
  assert.equal(botToolOffer({ tools: [ask, "mcp__alfred__bot_list"] }, []).botProposals, "list");
  for (const tools of [[], ["mcp__alfred__bot_list"], ["mcp__alfred__bot_propose"], ["WebSearch"]]) assert.equal(botToolOffer({ tools }, []).botAsk, false, tools.join());
});

test("g. the proposal card for a bot with bot_ask shows its label and no maker warning, and the tool is not refused as unknown", async () => {
  const ask = "mcp__alfred__bot_ask";
  const s = setup([{ tap: "确认" }, { tap: "确认" }]);
  const created = await s.call("bot_propose", { ...reader, id: "asker", tools: [ask] });
  assert.ok(!created.isError, textOf(created));
  assert.deepEqual(s.store.get("asker")?.tools, [ask]);
  const card = s.asked[0]?.question ?? "";
  assert.ok(card.includes("向其他 bot 提问（每次由你确认，可查看 bot 列表）"), card);
  assert.ok(!card.includes(BOT_MAKER_WARNING));
  const changed = await s.call("bot_propose", { id: "asker", tools: [ask, "WebSearch"] });
  assert.ok(!changed.isError, textOf(changed));
  assert.ok(s.asked[1]?.question.includes("向其他 bot 提问"));
  assert.ok(!s.asked[1]?.question.includes(BOT_MAKER_WARNING));
  const refused = await s.call("bot_propose", { id: "asker", tools: ["bogus"] });
  assert.ok(textOf(refused).includes("mcp__alfred__bot_ask (every ask needs the owner's tap)"), "the refusal lists the name");
});
