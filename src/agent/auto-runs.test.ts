// Auto mode in shadow on the real handler (#543), with a fake agent: the notice on a denial and the booking of the local fallback
// classifier's cost. No model is called, nothing is sent anywhere.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import type { Outbound } from "../channels.ts";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-auto-runs-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
  ALFRED_DAILY_BUDGET_USD: "5",
});
delete process.env.ALFRED_AUTO_MODE;

const { createAgentHandler } = await import("./handler.ts");
const { EventLog } = await import("../events.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { MODELS } = await import("./config.ts");
const { AUTO_DECISIONS_LOG, denialNotice, readDecisions } = await import("./auto-mode.ts");
const { readRunFile } = await import("../runs.ts");
const { querySpend } = await import("../spend.ts");
const { localDate } = await import("../files.ts");

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.ALFRED_AUTO_MODE;
  mock.restoreAll();
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(what: string, done: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** What a turn sends: its messages before the result, then one result per entry of `results` (the first answers the message). */
type Turn = (options: Options) => { messages: object[]; results: Record<string, unknown>[] };

/** Stands in for the SDK's query(): each message of the input gets the turn's messages and results. */
function fakeAgent(turn: Turn) {
  const queries: Options[] = [];
  const runQuery = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const options = params.options ?? {};
    queries.push(options);
    const outbox: object[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const push = (message: object) => {
      outbox.push(message);
      wake?.();
    };
    void (async () => {
      for await (const message of params.prompt) {
        push({ type: "system", subtype: "init", session_id: "sess-1" });
        const { messages, results } = turn(options);
        for (const m of messages) push(m);
        results.forEach((r, i) =>
          push({ type: "result", subtype: "success", is_error: false, result: "好的", num_turns: 1, total_cost_usd: 0, modelUsage: {}, permission_denials: [], session_id: "sess-1", ...(i === 0 ? { user_message_uuid: message.uuid } : {}), ...r }),
        );
      }
    })().finally(() => {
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
    }
    return Object.assign(messages(), { stopTask: async () => {}, setModel: async () => {}, interrupt: async () => ({ still_queued: [] }) });
  }) as unknown as typeof query;
  return { runQuery, queries };
}

let stacks = 0;
function start(turn: Turn) {
  const dir = path.join(tmp, `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const tasks = new TaskStore({ file: path.join(dir, "tasks.json"), events });
  const texts: string[] = [];
  const out: Outbound = {
    channel: "app",
    async text(text) {
      texts.push(text);
    },
    async file() {
      return "file";
    },
  };
  const agent = fakeAgent(turn);
  const handler = createAgentHandler({ out, events, stateFile: path.join(dir, "agent-state.json"), runQuery: agent.runQuery, tasks });
  cleanups.push(() => handler.shutdown());
  const runIds = () => events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data.id] : []));
  const ended = (id: string) => {
    const status = readRunFile(id)?.status;
    return status !== undefined && status !== "running" && status !== "queued";
  };
  const notices = () => events.readSince(0).flatMap((e) => (e.type === "message.created" && e.data.text.startsWith("自动判断") ? [e.data] : []));
  return { handler, agent, texts, runIds, ended, notices };
}

const toolUse = (id: string, name: string, input: Record<string, unknown> = {}, model: string = MODELS.sonnet, parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { model, content: [{ type: "tool_use", id, name, input }] },
});

test("Invariant 8: on the real handler, a denied call and an unchecked one each send the owner one notice and leave one line, however often the frame and the results name them", async () => {
  process.env.ALFRED_AUTO_MODE = "shadow";
  const before = readDecisions().length;
  const t = start(() => ({
    messages: [
      toolUse("toolu_a", "mcp__alfred__task_create", { title: "x" }),
      toolUse("toolu_b", "mcp__alfred__bot_ask", { botId: "tax", brief: "x" }),
      { type: "system", subtype: "permission_denied", tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_a", decision_reason_type: "classifier" },
    ],
    results: [
      { permission_denials: [{ tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_a", tool_input: { title: "x" } }] },
      {
        permission_denials: [
          { tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_a", tool_input: { title: "x" } },
          { tool_name: "mcp__alfred__bot_ask", tool_use_id: "toolu_b", tool_input: {}, auto_mode_unchecked: "no_verdict" },
        ],
      },
    ],
  }));
  await t.handler.submit({ text: "帮我建个任务", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.equal(t.agent.queries[0]?.permissionMode, "auto");
  assert.deepEqual(
    t.texts.filter((text) => text.startsWith("自动判断")),
    [denialNotice("新任务"), denialNotice("问助手")],
  );
  // Alfred's code's message, not the run's reply: no run id, so the reply counts and the friction reading skip it.
  assert.deepEqual(t.notices().map((m) => [m.direction, m.runId]), [["out", undefined], ["out", undefined]]);
  const lines = readDecisions().slice(before);
  assert.deepEqual(
    lines.map((d) => [d.runId, d.group, d.verdict, d.tap]),
    [
      [runId, "tasks", "deny", "none"],
      [runId, "ask", "unchecked", "none"],
    ],
  );
});

test("Invariant 8: a turn the SDK ends with is_error because of an unchecked call still sends one notice and one line, and the run ends done", async () => {
  process.env.ALFRED_AUTO_MODE = "shadow";
  const before = readDecisions().length;
  // The shape sdk.d.ts gives such a turn: subtype success, is_error true, the final assistant text in `result`.
  const t = start(() => ({
    messages: [toolUse("toolu_u", "mcp__alfred__task_update", { taskId: "abc123" })],
    results: [{ is_error: true, result: "没能改成。", permission_denials: [{ tool_name: "mcp__alfred__task_update", tool_use_id: "toolu_u", tool_input: {}, auto_mode_unchecked: "no_verdict" }] }],
  }));
  await t.handler.submit({ text: "把任务改到九点", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.equal(readRunFile(runId)?.status, "done");
  assert.deepEqual(t.texts.filter((text) => text.startsWith("自动判断")), [denialNotice("改任务")]);
  // Nothing failed: the turn's own text reaches the owner, and no line calls it an error.
  assert.ok(t.texts.includes("没能改成。"), JSON.stringify(t.texts));
  assert.deepEqual(t.texts.filter((text) => text.startsWith("出错了")), []);
  assert.deepEqual(readDecisions().slice(before).map((d) => [d.group, d.verdict]), [["tasks", "unchecked"]]);
});

const UNCHECKED = { tool_name: "mcp__alfred__task_update", tool_use_id: "toolu_u", tool_input: {}, auto_mode_unchecked: "no_verdict" as const };

test("Invariant 8: an unchecked-only is_error turn with no text sends 完成。", async () => {
  process.env.ALFRED_AUTO_MODE = "shadow";
  const t = start(() => ({ messages: [toolUse("toolu_u", "mcp__alfred__task_update", {})], results: [{ is_error: true, result: "  ", permission_denials: [UNCHECKED] }] }));
  await t.handler.submit({ text: "把任务改到九点", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.ok(t.texts.includes("完成。"), JSON.stringify(t.texts));
  assert.deepEqual(t.texts.filter((text) => text.startsWith("出错了")), []);
});

test("Invariant 8: an is_error turn with an ordinary denial beside the unchecked one is still an error", async () => {
  process.env.ALFRED_AUTO_MODE = "shadow";
  const t = start(() => ({
    messages: [toolUse("toolu_u", "mcp__alfred__task_update", {})],
    results: [{ is_error: true, result: "没能改成。", permission_denials: [UNCHECKED, { tool_name: "Bash", tool_use_id: "toolu_o", tool_input: {} }] }],
  }));
  await t.handler.submit({ text: "把任务改到九点", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.ok(t.texts.includes("出错了：没能改成。"), JSON.stringify(t.texts));
});

test("Invariant 8: an is_error turn with the setting off is still an error, whatever its denials carry", async () => {
  const t = start(() => ({ messages: [toolUse("toolu_u", "mcp__alfred__task_update", {})], results: [{ is_error: true, result: "没能改成。", permission_denials: [UNCHECKED] }] }));
  await t.handler.submit({ text: "把任务改到九点", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.ok(t.texts.includes("出错了：没能改成。"), JSON.stringify(t.texts));
});

test("Invariant 8: with the setting off nothing is noticed or logged, whatever the results say", async () => {
  const before = fs.existsSync(AUTO_DECISIONS_LOG) ? readDecisions().length : 0;
  const t = start(() => ({
    messages: [toolUse("toolu_a", "mcp__alfred__task_create")],
    results: [{ permission_denials: [{ tool_name: "mcp__alfred__task_create", tool_use_id: "toolu_a", tool_input: {} }] }],
  }));
  await t.handler.submit({ text: "帮我建个任务", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.equal(t.agent.queries[0]?.permissionMode, "dontAsk");
  assert.deepEqual(t.texts.filter((text) => text.startsWith("自动判断")), []);
  assert.equal(readDecisions().length, before);
});

/** The lines the log wrote while a test ran. */
function logged() {
  const info = mock.method(console, "log", () => {});
  const warn = mock.method(console, "error", () => {});
  return () => [...info.mock.calls, ...warn.mock.calls].map((call) => String(call.arguments[0]));
}

const FALLBACK = "claude-sonnet-5";

test("Invariant 7: in a shadow run a model the run never spoke with is booked as the classifier, out of the main thread's spend, and the run's log line names it", async () => {
  process.env.ALFRED_AUTO_MODE = "shadow";
  const lines = logged();
  const t = start(() => ({
    messages: [toolUse("toolu_x", "Read", {}, MODELS.sonnet), toolUse("toolu_y", "Read", {}, MODELS.haiku, "toolu_agent")],
    results: [{ total_cost_usd: 0.15, modelUsage: { [MODELS.sonnet]: { costUSD: 0.1 }, [MODELS.haiku]: { costUSD: 0.02 }, [FALLBACK]: { costUSD: 0.03 } } }],
  }));
  await t.handler.submit({ text: "你好", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  const record = readRunFile(runId);
  assert.ok(record);
  assert.equal(record.costUsd, 0.15, "the whole cost still counts toward the caps");
  assert.deepEqual(record.classifier?.modelCostUsd, { [FALLBACK]: 0.03 }, "a subagent's model is not the classifier");
  const report = querySpend({ from: localDate(new Date()), to: localDate(new Date()), groupBy: "role" }, [record], []);
  const rows = Object.fromEntries(report.runRecords.rows.map((r) => [r.key, Number(r.usd.toFixed(6))]));
  assert.deepEqual(rows, { "(main thread)": 0.12, classifier: 0.03 });
  const done = lines().find((l) => l.includes(`agent run done run=${runId}`));
  assert.ok(done?.includes(`classifier=[${FALLBACK}`), done);
});

test("Invariant 7: with the setting off nothing is booked as the classifier", async () => {
  const t = start(() => ({
    messages: [toolUse("toolu_x", "Read", {}, MODELS.sonnet)],
    results: [{ total_cost_usd: 0.13, modelUsage: { [MODELS.sonnet]: { costUSD: 0.1 }, [FALLBACK]: { costUSD: 0.03 } } }],
  }));
  await t.handler.submit({ text: "你好", files: [] });
  const [runId] = t.runIds();
  assert.ok(runId);
  await until("the run to end", () => t.ended(runId));
  assert.equal(readRunFile(runId)?.classifier, undefined);
});
