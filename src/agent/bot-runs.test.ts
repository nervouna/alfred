// A bot's scheduled task runs and revisions of its documents, on a fake channel and a fake agent with a real git dir and
// document store: no model is called, nothing is sent anywhere.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import type { Message, Run } from "../api/schema.ts";
import type { Outbound } from "../channels.ts";
import type { Documents } from "../documents/register.ts";

// Schedules are local times: pin the zone before any date is made, so the result does not depend on the machine.
process.env.TZ = "Asia/Taipei";
// store.ts and config.ts read these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-bot-runs-")));
const workspace = path.join(tmp, "workspace");
Object.assign(process.env, {
  ALFRED_WORKSPACE: workspace,
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
  ALFRED_DAILY_BUDGET_USD: "5",
});

const { createAgentHandler } = await import("./handler.ts");
const { EventLog } = await import("../events.ts");
const { DocumentStore } = await import("../documents/store.ts");
const { Versions } = await import("../documents/versions.ts");
const { deliverDocument } = await import("../documents/register.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { BotStore } = await import("../bots/store.ts");
const { localDate } = await import("../files.ts");

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(what: string, done: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

type Ended = string | Record<string, unknown>;
type TurnFn = (prompt: string, options: Options) => Promise<Ended>;

interface Query {
  options: Options;
  prompts: string[];
}

/** Stands in for the SDK's query(): answers every message of the input with one result, in a turn of its own. */
function fakeAgent(turn: TurnFn = async () => "报告已写好") {
  const queries: Query[] = [];
  const runQuery = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const options = params.options ?? {};
    const record: Query = { options, prompts: [] };
    queries.push(record);
    const outbox: object[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let failure: unknown;
    const push = (message: object) => {
      outbox.push(message);
      wake?.();
    };
    void (async () => {
      for await (const message of params.prompt) {
        const prompt = String(message.message.content);
        record.prompts.push(prompt);
        push({ type: "system", subtype: "init", session_id: "sess-1" });
        const result = await turn(prompt, options);
        push({
          type: "result",
          subtype: "success",
          is_error: false,
          result: typeof result === "string" ? result : "",
          num_turns: 1,
          total_cost_usd: 0,
          modelUsage: {},
          session_id: "sess-1",
          user_message_uuid: message.uuid,
          ...(typeof result === "string" ? {} : result),
        });
      }
    })()
      .catch((err: unknown) => (failure = err))
      .finally(() => {
        ended = true;
        wake?.();
      });
    async function* messages() {
      for (;;) {
        const next = outbox.shift();
        if (next) {
          yield next;
          continue;
        }
        if (ended) break;
        await new Promise<void>((resolve) => (wake = resolve));
      }
      if (failure) throw failure;
    }
    return Object.assign(messages(), { stopTask: async () => {}, setModel: async () => {}, interrupt: async () => ({ still_queued: [] }) });
  }) as unknown as typeof query;
  return { runQuery, queries };
}

/** Calls one of Alfred's tools, as the agent of the query with these options would. */
async function callTool(options: Options, name: string, args: Record<string, unknown>): Promise<string> {
  const server = options.mcpServers?.alfred as unknown as {
    instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> };
  };
  const tool = server.instance._registeredTools[name];
  assert.ok(tool, name);
  const result = (await tool.handler(args, {})) as { content: { text: string }[] };
  return result.content.map((c) => c.text).join("\n");
}

const TAX = {
  id: "tax",
  name: "报税助手",
  description: "Helps the owner with tax filing",
  instructions: "Answer only about tax. Keep working notes in your notes folder.",
  model: "opus",
  runBudgetUsd: 7,
  tools: ["WebSearch"],
} as const;

// Tuesday 09:00 in Taipei.
const T0 = new Date("2026-10-27T01:00:00Z");
let clock = T0;
let stacks = 0;

/** Everything a handler needs: a task store, documents with a git dir, a bot store holding `tax`, and an event log, all of their own. */
async function stack() {
  clock = T0;
  const dir = path.join(tmp, `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const tasks = new TaskStore({ file: path.join(dir, "tasks.json"), events, now: () => clock });
  const gitDir = path.join(dir, "versions.git");
  const versions = new Versions({ workspace, gitDir });
  await versions.init();
  const docStore = new DocumentStore({ file: path.join(dir, "documents.json"), events });
  const documents: Documents = { versions, store: docStore };
  const bots = new BotStore({ file: path.join(dir, "bots.json"), events: new EventLog(path.join(dir, "bots-events.jsonl")) });
  bots.create({ ...TAX, tools: [...TAX.tools] });
  return { dir, events, tasks, documents, bots, stateFile: path.join(dir, "agent-state.json") };
}
type Stack = Awaited<ReturnType<typeof stack>>;

/** A bot store that holds no bot: the owner has removed them all since the task or the document was made. */
function noBots(s: Stack) {
  return new BotStore({ file: path.join(s.dir, "no-bots.json"), events: new EventLog(path.join(s.dir, "no-bots-events.jsonl")) });
}

function start(s: Stack, turn?: TurnFn, bots = s.bots) {
  const out: { texts: string[] } = { texts: [] };
  const app: Outbound = {
    channel: "app",
    async text(text) {
      out.texts.push(text);
    },
    async file() {
      return "file";
    },
  };
  const agent = fakeAgent(turn);
  const handler = createAgentHandler({ out: app, events: s.events, stateFile: s.stateFile, runQuery: agent.runQuery, tasks: s.tasks, documents: s.documents, bots });
  cleanups.push(() => handler.shutdown());
  const messages = (): Message[] => s.events.readSince(0).flatMap((e) => (e.type === "message.created" ? [e.data] : []));
  const lastRuns = (): Run[] => [...new Map(s.events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : [])).map((r) => [r.id, r])).values()];
  const state = (): Record<string, Record<string, unknown>> => {
    try {
      return JSON.parse(fs.readFileSync(s.stateFile, "utf8")) as Record<string, Record<string, unknown>>;
    } catch {
      return {};
    }
  };
  return { handler, out, agent, messages, lastRuns, state };
}

const dailyBrief = { brief: "Check the filing dates and write a one-line report.", schedule: { kind: "once", at: new Date(T0.getTime() + 60_000).toISOString() } } as const;

test("a bot's task run uses the bot's prompt and tools with the task's model and budget, and its record and messages carry the bot's id", async () => {
  const s = await stack();
  const task = s.tasks.create({ botId: "tax", title: "税务提醒", model: "haiku", budgetUsd: 0.4, ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  const t = start(s);
  await until("the run to end", () => t.lastRuns().some((r) => r.taskId === task.id && r.status === "done"));

  const q = t.agent.queries[0];
  assert.ok(q);
  assert.equal(q.options.model, "claude-haiku-5-5", "the task's model, not the bot's opus");
  assert.equal(q.options.maxBudgetUsd, 0.4, "the task's budget, not the bot's 7");
  assert.equal(q.options.persistSession, false);
  assert.equal(q.options.resume, undefined, "no kept session");
  assert.equal(q.options.cwd, workspace);
  assert.ok(Array.isArray(q.options.tools) && q.options.tools.includes("WebSearch") && !q.options.tools.includes("AskUserQuestion"), "the bot's tools, no questions");
  assert.ok(!(q.options.allowedTools ?? []).some((name) => name.startsWith("mcp__alfred__task_")), "no task tools");
  const prompt = String(q.options.systemPrompt);
  assert.match(prompt, /You are 报税助手/);
  assert.match(prompt, /<owner-instructions>\nAnswer only about tax/);
  assert.match(prompt, /You may write only your home and \.trash\/ in this run/);
  assert.match(q.prompts[0] ?? "", /Write the report under bots\/tax\/reports\/tasks\//);

  const run = t.lastRuns().find((r) => r.taskId === task.id);
  assert.equal(run?.botId, "tax");
  const mine = t.messages().filter((m) => m.runId === run?.id);
  assert.ok(mine.length > 0 && mine.every((m) => m.botId === "tax"), "every message of the run names the bot");
  assert.equal(fs.existsSync(path.join(workspace, "bots", "tax", "reports")), true, "the bot's home exists");
});

test("a bot's task run leaves its delivery note on bot:<id>, which that bot's next message folds in and Alfred's does not; its spend counts on the owner", async () => {
  const s = await stack();
  const task = s.tasks.create({ botId: "tax", title: "税务提醒", ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  const t = start(s, async () => ({ result: "本月申报截止日是 15 号", total_cost_usd: 0.03 }));
  await until("the run to end", () => t.lastRuns().some((r) => r.taskId === task.id && r.status === "done"));
  await until("the note", () => Array.isArray(t.state()["bot:tax"]?.taskDeliveries));

  const state = t.state();
  const notes = state["bot:tax"]?.taskDeliveries as { taskId: string; summary: string }[];
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.taskId, task.id);
  assert.match(notes[0]?.summary ?? "", /申报截止日/);
  assert.equal(state.owner?.taskDeliveries, undefined, "Alfred's record holds none");
  assert.ok(Math.abs(Number(state.owner?.spendDayUsd) - 0.03) < 1e-9, "the day's spend is the owner's");
  assert.equal(state["bot:tax"]?.spendDayUsd, undefined, "the bot's record holds none");
  assert.equal(state.owner?.spendDay, localDate());

  // Alfred's chat does not see it.
  await t.handler.submit({ text: "你好", files: [] });
  await until("Alfred's run", () => t.agent.queries.length === 2);
  assert.doesNotMatch(t.agent.queries[1]?.prompts[0] ?? "", /税务提醒/);
  assert.ok(Array.isArray(t.state()["bot:tax"]?.taskDeliveries), "and left the bot's note alone");

  // The bot's chat folds it in once.
  await t.handler.submit({ text: "有什么新情况", files: [], botId: "tax" });
  await until("the bot's run", () => t.agent.queries.length === 3);
  assert.match(t.agent.queries[2]?.prompts[0] ?? "", /税务提醒/);
  assert.match(t.agent.queries[2]?.prompts[0] ?? "", /申报截止日/);
  await until("the note to clear", () => t.state()["bot:tax"]?.taskDeliveries === undefined);
});

test("a task whose bot is gone does not start: one line in Alfred's chat, no run, and the occurrence is dropped", async () => {
  const s = await stack();
  const task = s.tasks.create({ botId: "tax", title: "旧任务", ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  const t = start(s, undefined, noBots(s));
  await until("the line", () => t.out.texts.length === 1);

  assert.match(t.out.texts[0] ?? "", /旧任务.*tax.*不存在/);
  const said = t.messages().find((m) => m.direction === "out");
  assert.equal(said?.botId, undefined, "said in Alfred's chat");
  assert.equal(t.agent.queries.length, 0, "no query");
  assert.equal(t.lastRuns().filter((r) => r.taskId === task.id).length, 0, "no run record");
  assert.deepEqual(s.tasks.get(task.id)?.skips, [], "not recorded as skipped either");
});

test("an Alfred task is unchanged: no bot id on its run or messages, its note on owner", async () => {
  const s = await stack();
  const task = s.tasks.create({ title: "晨报", ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  const t = start(s);
  await until("the run to end", () => t.lastRuns().some((r) => r.taskId === task.id && r.status === "done"));
  await until("the note", () => Array.isArray(t.state().owner?.taskDeliveries));

  assert.equal(t.lastRuns().find((r) => r.taskId === task.id)?.botId, undefined);
  assert.ok(t.messages().every((m) => m.botId === undefined));
  assert.equal(t.state()["bot:tax"], undefined);
  assert.match(t.agent.queries[0]?.prompts[0] ?? "", /Write the report under reports\/tasks\//);
  assert.doesNotMatch(String(t.agent.queries[0]?.options.systemPrompt), /You are 报税助手/);
});

test("a delivery by a bot's run makes a document of the bot, Alfred's makes one with none", async () => {
  const s = await stack();
  const bot = s.tasks.create({ botId: "tax", title: "税务提醒", ...dailyBrief }, "manual");
  const alfred = s.tasks.create({ title: "晨报", ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  fs.mkdirSync(path.join(workspace, "bots", "tax", "reports"), { recursive: true });
  fs.mkdirSync(path.join(workspace, "reports"), { recursive: true });
  const t = start(s, async (prompt, options) => {
    const isBot = /税务提醒/.test(prompt);
    const rel = isBot ? "bots/tax/reports/due.md" : "reports/morning.md";
    fs.writeFileSync(path.join(workspace, rel), `# ${isBot ? "申报" : "晨报"}\n\n内容\n`);
    await callTool(options, "deliver", { path: rel });
    return "送达";
  });
  await until("both runs", () => [bot.id, alfred.id].every((id) => t.lastRuns().some((r) => r.taskId === id && r.status === "done")));

  assert.equal(s.documents.store.byPath("bots/tax/reports/due.md")?.botId, "tax");
  assert.equal(s.documents.store.byPath("reports/morning.md")?.botId, undefined);
});

async function botDocument(s: Stack, botId?: string) {
  const rel = botId ? `bots/${botId}/reports/rev-${stacks}.md` : `reports/rev-${stacks}.md`;
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const content = "# 海边小记\n\n清晨的海面很平静。\n";
  fs.writeFileSync(abs, content);
  const delivered = await deliverDocument(s.documents, { path: rel, abs, size: Buffer.byteLength(content), runId: "k7m2qa", botId });
  assert.ok(delivered);
  const document = s.documents.store.get(delivered.documentId);
  assert.ok(document);
  return document;
}

const batch = (documentId: string, version: string) => ({
  type: "document.revise" as const,
  documentId,
  version,
  annotations: [{ target: { kind: "document" as const }, comment: "整体再顺一顺" }],
});

test("a revision of a bot's document runs as the bot with the unattended scope, and its note goes to bot:<id>", async () => {
  const s = await stack();
  const document = await botDocument(s, "tax");
  assert.equal(document.botId, "tax");
  const t = start(s);
  const reply = t.handler.reviseDocument(batch(document.id, document.version));
  assert.ok(reply.ok);
  const runId = reply.body.runId;
  await until("the revision to end", () => t.lastRuns().find((r) => r.id === runId)?.status === "done");
  await until("the note", () => Array.isArray(t.state()["bot:tax"]?.revisionDeliveries));

  const q = t.agent.queries[0];
  assert.ok(q);
  assert.equal(q.options.persistSession, false);
  assert.match(String(q.options.systemPrompt), /You are 报税助手/);
  assert.match(String(q.options.systemPrompt), /You may write only your home and \.trash\/ in this run/);
  assert.ok((q.options.allowedTools ?? []).includes("mcp__alfred__reply_annotation"), "it answers annotations");
  assert.equal(t.lastRuns().find((r) => r.id === runId)?.botId, "tax");
  const said = t.messages().filter((m) => m.runId === runId);
  assert.ok(said.length > 0 && said.every((m) => m.botId === "tax"));
  assert.equal(t.state().owner?.revisionDeliveries, undefined, "Alfred's record holds none");
});

test("a revision of a bot's document whose bot is gone ends failed with a reason, and the annotations go back to the owner", async () => {
  const s = await stack();
  const document = await botDocument(s, "tax");
  const t = start(s, undefined, noBots(s));
  const reply = t.handler.reviseDocument(batch(document.id, document.version));
  assert.ok(reply.ok);
  const runId = reply.body.runId;
  await until("the revision to end", () => t.lastRuns().find((r) => r.id === runId)?.status === "failed");

  assert.equal(t.agent.queries.length, 0, "no query");
  assert.match(t.lastRuns().find((r) => r.id === runId)?.error ?? "", /tax.*不存在/);
  const annotations = s.documents.store.annotations(document.id);
  assert.ok(annotations.length > 0 && annotations.every((a) => a.state === "returned"), "the annotations are the owner's again");
  assert.equal(s.documents.store.revisionOf(document.id), undefined);
});

test("a revision of Alfred's document runs as Alfred, with no bot in its prompt", async () => {
  const s = await stack();
  const document = await botDocument(s);
  const t = start(s);
  const reply = t.handler.reviseDocument(batch(document.id, document.version));
  assert.ok(reply.ok);
  await until("the revision to end", () => t.lastRuns().find((r) => r.id === reply.body.runId)?.status === "done");
  assert.doesNotMatch(String(t.agent.queries[0]?.options.systemPrompt), /You are 报税助手/);
  assert.equal(t.lastRuns().find((r) => r.id === reply.body.runId)?.botId, undefined);
  await until("the note", () => Array.isArray(t.state().owner?.revisionDeliveries));
});

/** A bot of its own, `ledger`, for the runs that cannot make its home. */
function addLedger(s: Stack): void {
  s.bots.create({ ...TAX, id: "ledger", name: "记账助手", tools: [...TAX.tools] });
}

/** Makes the bot's reports folder a plain file, so its home cannot be made. */
function blockReports(botId: string): void {
  const home = path.join(workspace, "bots", botId);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "reports"), "not a folder");
}

test("a revision whose bot home cannot be made ends failed and returns its annotations, and a second revision of the document can start", async () => {
  const s = await stack();
  addLedger(s);
  const document = await botDocument(s, "ledger");
  const reports = path.join(workspace, "bots", "ledger", "reports");
  fs.renameSync(reports, `${reports}-aside`);
  fs.writeFileSync(reports, "not a folder");
  const t = start(s);
  const first = t.handler.reviseDocument(batch(document.id, document.version));
  assert.ok(first.ok);
  const runId = first.body.runId;
  await until("the revision to end", () => t.lastRuns().find((r) => r.id === runId)?.status === "failed");

  assert.equal(t.agent.queries.length, 0, "no query");
  assert.match(t.lastRuns().find((r) => r.id === runId)?.error ?? "", /bots\/ledger\/reports cannot be made/);
  assert.deepEqual(s.documents.store.annotations(document.id).map((a) => [a.state, a.returnReason]), [["returned", "failed"]]);
  assert.equal(s.documents.store.revisionOf(document.id), undefined);
  const said = t.messages().filter((m) => m.runId === runId);
  assert.equal(said.length, 1);
  assert.match(said[0]?.text ?? "", /失败/);

  fs.rmSync(reports);
  fs.renameSync(`${reports}-aside`, reports);
  const second = t.handler.reviseDocument(batch(document.id, document.version));
  assert.ok(second.ok, second.ok ? "" : second.error);
  await until("the second revision to end", () => t.lastRuns().find((r) => r.id === second.body.runId)?.status === "done");
  assert.equal(t.agent.queries.length, 1, "the second revision ran");
});

test("a bot's chat run whose home cannot be made ends failed, and the failure is told in the bot's chat", async () => {
  const s = await stack();
  addLedger(s);
  blockReports("ledger");
  const t = start(s);
  await t.handler.submit({ text: "你好", files: [], botId: "ledger" });
  await until("the run to fail", () => t.lastRuns().some((r) => r.botId === "ledger" && r.status === "failed"));

  assert.equal(t.agent.queries.length, 0, "no query");
  assert.ok(t.messages().some((m) => m.direction === "out" && m.botId === "ledger" && /执行出错：.*bots\/ledger\/reports cannot be made/.test(m.text)));
});

test("a bot's task run whose home cannot be made ends failed, and the failure is told in the bot's chat", async () => {
  const s = await stack();
  addLedger(s);
  blockReports("ledger");
  const task = s.tasks.create({ botId: "ledger", title: "记账提醒", ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  const t = start(s);
  await until("the run to fail", () => t.lastRuns().some((r) => r.taskId === task.id && r.status === "failed"));

  assert.equal(t.agent.queries.length, 0, "no query");
  assert.match(t.lastRuns().find((r) => r.taskId === task.id)?.error ?? "", /bots\/ledger\/reports cannot be made/);
  assert.ok(t.messages().some((m) => m.botId === "ledger" && /运行失败：.*bots\/ledger\/reports cannot be made/.test(m.text)));
});

test("a bot's task run that ends quietly posts nothing in the bot's chat and leaves no delivery note, and records the note", async () => {
  const s = await stack();
  const task = s.tasks.create({ botId: "tax", title: "税务提醒", ...dailyBrief }, "manual");
  clock = new Date(T0.getTime() + 120_000);
  const t = start(s, async (_prompt, options) => {
    assert.match(await callTool(options, "end_quietly", { note: "截止日未变" }), /Noted/);
    return "没有变化。";
  });
  await until("the run to end", () => t.lastRuns().some((r) => r.taskId === task.id && r.status === "done"));
  await new Promise((resolve) => setTimeout(resolve, 50));

  const run = t.lastRuns().find((r) => r.taskId === task.id);
  assert.equal(run?.botId, "tax");
  assert.equal(run?.quietNote, "截止日未变");
  assert.deepEqual(t.messages().filter((m) => m.runId === run?.id), [], "no message in the bot's chat");
  assert.equal(t.state()["bot:tax"]?.taskDeliveries, undefined, "no delivery note");
  assert.equal(t.state().owner?.taskDeliveries, undefined);
});

test("a bot's task with three quiet runs in a row tells the bot's chat, not Alfred's, and leaves its note there", async () => {
  const s = await stack();
  const task = s.tasks.create({ botId: "tax", title: "税务提醒", brief: "Check.", schedule: { kind: "daily", time: "23:00" } }, "manual");
  const t = start(s, async (_prompt, options) => {
    await callTool(options, "end_quietly", { note: "截止日未变" });
    return "没有变化。";
  });
  for (let i = 1; i <= 3; i++) {
    assert.equal(t.handler.runTask(task.id), true);
    await until("the run to end", () => t.lastRuns().filter((r) => r.taskId === task.id && r.status === "done").length >= i);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  const lines = t.messages().filter((m) => m.direction === "out" && m.text.includes("没有新内容"));
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.botId, "tax");
  assert.equal(lines[0]?.taskId, task.id);
  assert.ok(Array.isArray(t.state()["bot:tax"]?.quietStreakNotes));
  assert.equal(t.state().owner?.quietStreakNotes, undefined);
});
