// The handler on a fake channel and a fake agent: no model is called, nothing is sent anywhere.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import type { LiveEvent, Message, Run } from "../api/schema.ts";
import type { Inbound, Outbound } from "../channels.ts";
import type { Documents } from "../documents/register.ts";

// store.ts and config.ts read these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-handler-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
});

const { createAgentHandler } = await import("./handler.ts");
const { readRulesForOwner, saveRules } = await import("./rules.ts");
const { memoryCommands } = await import("./memory-edit.ts");
const { MEMORY_LOCK_FILE } = await import("./memory-scan.ts");
const { MemoryLock } = await import("./memory.ts");
const { EventLog, isLiveEvent } = await import("../events.ts");
const { readRunFile } = await import("../runs.ts");
const { InvalidAnswer, appOutbound } = await import("../channels.ts");
const { DocumentStore, readDocumentFile } = await import("../documents/store.ts");
const { TRASH_STATE_FILE } = await import("../documents/purge.ts");
const { Versions } = await import("../documents/versions.ts");
const { BotStore } = await import("../bots/store.ts");
const { FrictionStore } = await import("../friction/store.ts");

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(what: string, done: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** What a turn returns when the handler interrupted it: the fake agent then ends it as the SDK does. */
const INTERRUPTED = Symbol("interrupted");
/** The same for an interrupt that landed before the model did anything: the result counts no turns. */
const INTERRUPTED_EARLY = Symbol("interrupted early");
/** A turn that ends with a result that reports its cost and the models it used, as the SDK's result does. */
interface Priced {
  result: string;
  total_cost_usd: number;
  modelUsage: Record<string, unknown>;
}

type Ended = string | Priced | typeof INTERRUPTED | typeof INTERRUPTED_EARLY;

/** What a fake turn can do while it runs. */
interface Turn {
  /** Sends a message to the handler, as the SDK does during a turn. */
  emit(message: object): void;
  /** Settles when the handler interrupts the turn. */
  interrupted: Promise<void>;
  options: Options;
}

type TurnFn = (prompt: string, signal: AbortSignal, turn: Turn) => Promise<Ended>;

/** A turn of the fake agent that ends when the test says so, when it is interrupted, or when the run is aborted. */
function held(interruptedAs: typeof INTERRUPTED | typeof INTERRUPTED_EARLY = INTERRUPTED) {
  const waiting: ((text: Ended) => void)[] = [];
  return {
    turn: (_prompt: string, signal: AbortSignal, turn: Turn) =>
      new Promise<Ended>((resolve, reject) => {
        waiting.push(resolve);
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        void turn.interrupted.then(() => {
          const i = waiting.indexOf(resolve);
          if (i >= 0) waiting.splice(i, 1);
          resolve(interruptedAs);
        });
      }),
    get waiting() {
      return waiting.length;
    },
    release: (text: string) => waiting.shift()?.(text),
  };
}

/** A turn that ignores interrupts and ends only when the run is aborted. */
const stubborn: TurnFn = (_prompt, signal) =>
  new Promise<Ended>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

const SESSION = "sess-1";

/** The result the SDK sends for a turn an interrupt cut short. */
function interruptedResult(uuid: string, numTurns = 3, costUsd = 0.02) {
  return {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: [],
    terminal_reason: "aborted_streaming",
    num_turns: numTurns,
    total_cost_usd: costUsd,
    modelUsage: {},
    session_id: SESSION,
    user_message_uuid: uuid,
    user_message_uuids: [uuid],
  };
}

/**
 * Stands in for the SDK's query(): answers every message of the task's input with one result, in a
 * turn of its own. `turn` says what a turn does; it can send more messages (stream events, tool
 * calls, task messages) with `emit`, and `agent.emit` sends one between turns.
 */
function fakeAgent(turn: TurnFn = async (prompt) => `echo: ${prompt}`) {
  const prompts: string[] = [];
  const signals: AbortSignal[] = [];
  const calls = { interrupt: 0, stopTask: [] as string[] };
  let current: { push: (message: object) => void; interrupt: () => void } | undefined;
  const runQuery = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const options = params.options ?? {};
    const signal = options.abortController?.signal ?? new AbortController().signal;
    signals.push(signal);
    const outbox: object[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let failure: unknown;
    const push = (message: object) => {
      outbox.push(message);
      wake?.();
    };
    let interrupt: () => void = () => {};
    const query = { push, interrupt: () => interrupt() };
    current = query;
    void (async () => {
      for await (const message of params.prompt) {
        const prompt = String(message.message.content);
        prompts.push(prompt);
        push({ type: "system", subtype: "init", session_id: SESSION });
        const interrupted = new Promise<void>((resolve) => (interrupt = resolve));
        const result = await turn(prompt, signal, { emit: push, interrupted, options });
        push(
          result === INTERRUPTED || result === INTERRUPTED_EARLY
            ? interruptedResult(message.uuid ?? "", result === INTERRUPTED ? 3 : 0)
            : {
                type: "result",
                subtype: "success",
                is_error: false,
                num_turns: 1,
                total_cost_usd: 0,
                modelUsage: {},
                session_id: SESSION,
                user_message_uuid: message.uuid,
                ...(typeof result === "string" ? { result } : result),
              },
        );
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
    return Object.assign(messages(), {
      stopTask: async (id: string) => void calls.stopTask.push(id),
      setModel: async () => {},
      interrupt: async () => {
        calls.interrupt++;
        query.interrupt();
        return { still_queued: [] };
      },
    });
  }) as unknown as typeof query;
  return { runQuery, prompts, signals, calls, emit: (message: object) => current?.push(message) };
}

/** A stream event, as the SDK sends it for the main agent (or for a subagent, with its Agent call's id). */
function streamEvent(event: object, parent: string | null = null) {
  return { type: "stream_event", event, parent_tool_use_id: parent, uuid: "00000000-0000-4000-8000-000000000000", session_id: SESSION };
}

const messageStart = (id: string, parent: string | null = null) => streamEvent({ type: "message_start", message: { id } }, parent);
const blockStart = (index: number, type: string, parent: string | null = null) =>
  streamEvent({ type: "content_block_start", index, content_block: { type } }, parent);
const textDelta = (index: number, text: string, parent: string | null = null) =>
  streamEvent({ type: "content_block_delta", index, delta: { type: "text_delta", text } }, parent);

const SONNET = "claude-sonnet-5-5";

/** A result that reports `costUsd` for sonnet, priced at a millionth of a dollar per input-token equivalent. */
function priced(text: string, costUsd = 0.001): Priced {
  const inputTokens = Math.round(costUsd * 1e6);
  return {
    result: text,
    total_cost_usd: costUsd,
    modelUsage: {
      [SONNET]: { inputTokens, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: costUsd, contextWindow: 200_000, maxOutputTokens: 64_000 },
    },
  };
}

/**
 * One response of the main agent as the stream sends it: message_start with the usage the API gives at its start, message_delta
 * with the output tokens and web searches it ended with, and message_stop.
 */
function response(id: string, model: string, usage: object, outputTokens: number, webSearches = 0): object[] {
  return [
    streamEvent({ type: "message_start", message: { id, model, usage } }),
    streamEvent({ type: "message_delta", delta: {}, usage: { output_tokens: outputTokens, server_tool_use: { web_search_requests: webSearches, web_fetch_requests: 0 } } }),
    streamEvent({ type: "message_stop" }),
  ];
}

/** Input 100, 1000 cache read and a 1-hour cache write of 200: 100 + 5×50 + 0.05×1000 (Sonnet 5.5 reads at half the usual weight) + 2×200 = 800 input-token equivalents with 50 output tokens. */
const FIRST = { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200 } };
/** Input 10 and a 5-minute cache write of 1000: 10 + 5×20 + 1.25×1000 = 1360 input-token equivalents with 20 output tokens, and two searches at 0.01. */
const SECOND = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 } };

/**
 * A turn that streams these messages, then waits until the run is aborted. `taken` settles once the handler has read them: a stop
 * sent before that would end the run before it saw the responses.
 */
function streamThenStall(messages: object[]): { turn: TurnFn; taken: Promise<void> } {
  let markTaken!: () => void;
  const taken = new Promise<void>((resolve) => (markTaken = resolve));
  const turn: TurnFn = async (prompt, signal, live) => {
    for (const message of messages) live.emit(message);
    // The handler reads each message in a microtask of its own; a timer lets all of them land first.
    await sleep(10);
    markTaken();
    return stubborn(prompt, signal, live);
  };
  return { turn, taken };
}

/** An assistant message with tool calls, from the main agent or, with a parent, from a subagent. */
function toolCalls(calls: { name: string; input: Record<string, unknown> }[], parent: string | null = null) {
  return {
    type: "assistant",
    parent_tool_use_id: parent,
    message: { id: "msg_tools", model: "claude-haiku-4-5", content: calls.map((c, i) => ({ type: "tool_use", id: `toolu_${i}`, ...c })) },
    uuid: "00000000-0000-4000-8000-000000000001",
    session_id: SESSION,
  };
}

/** The main agent starts background subagent number `n`: the guard hook admits its Agent call, then the task starts. */
async function startBackground(turn: Turn, n: number) {
  const toolUseId = `toolu_bg${n}`;
  const description = `读第 ${n} 页`;
  const input = {
    hook_event_name: "PreToolUse",
    tool_name: "Agent",
    tool_use_id: toolUseId,
    tool_input: { subagent_type: "collector", description, prompt: `brief ${n}`, run_in_background: true },
  };
  const hooks = (turn.options.hooks?.PreToolUse ?? []).flatMap((matcher) => matcher.hooks);
  for (const hook of hooks) await hook(input as never, toolUseId, { signal: new AbortController().signal });
  turn.emit({ type: "system", subtype: "task_started", task_id: `agent-${n}`, tool_use_id: toolUseId, subagent_type: "collector", description, task_type: "local_agent", is_backgrounded: true });
  return { toolUseId, agentId: `agent-${n}` };
}

/** What the SDK sends when a background subagent ends. */
const taskNotification = (agentId: string, status = "completed") => ({ type: "system", subtype: "task_notification", task_id: agentId, status });

/** The turn a subagent's report starts: it answers no message. */
const reportTurn = (text: string) => [
  { type: "system", subtype: "init", session_id: SESSION },
  { type: "result", subtype: "success", is_error: false, result: text, num_turns: 1, total_cost_usd: 0, modelUsage: {}, session_id: SESSION },
];

/** A channel that records what it is asked to send and refuses every text while `refusing` is set. */
function fakeApp() {
  const texts: string[] = [];
  const files: { path: string; caption?: string }[] = [];
  const state = { refusing: false, waiting: false, hold: undefined as Promise<void> | undefined };
  const out: Outbound = {
    channel: "app",
    async text(text) {
      const hold = state.hold;
      state.hold = undefined;
      if (hold) {
        state.waiting = true;
        await hold;
        state.waiting = false;
      }
      if (state.refusing) throw new Error("the channel refused the message");
      texts.push(text);
    },
    async file(absPath, caption) {
      if (caption) texts.push(caption);
      files.push({ path: absPath, caption });
      return "file";
    },
  };
  return { out, texts, files, state };
}

let states = 0;
let logs = 0;

/** A handler on a fake channel, a log of its own and a state file of its own (or the given one). */
function setup(options: { turn?: TurnFn; interruptMs?: number; stateFile?: string; documents?: Documents; bots?: InstanceType<typeof BotStore>; friction?: InstanceType<typeof FrictionStore> } = {}) {
  const app = fakeApp();
  const stateFile = options.stateFile ?? path.join(tmp, `state-${states++}`, "agent-state.json");
  const events = new EventLog(path.join(tmp, `events-${logs++}`, "events.jsonl"));
  const agent = fakeAgent(options.turn);
  const handler = createAgentHandler({
    out: app.out,
    events,
    stateFile,
    runQuery: agent.runQuery,
    interruptMs: options.interruptMs,
    documents: options.documents,
    bots: options.bots,
    friction: options.friction,
  });
  cleanups.push(() => handler.shutdown());
  const live: LiveEvent[] = [];
  events.subscribe((event) => {
    if (isLiveEvent(event)) live.push(event);
  });
  const messages = (): Message[] => events.readSince(0).flatMap((e) => (e.type === "message.created" ? [e.data] : []));
  const runs = (): Run[] => events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : []));
  const questions = () => events.readSince(0).flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const answered = () => events.readSince(0).flatMap((e) => (e.type === "question.answered" ? [e.data] : []));
  const finished = (n = 1) => runs().filter((r) => r.kind === "task" && r.status !== "running").length >= n;
  const send = (text: string, more: Partial<Inbound> = {}) => handler.submit({ text, files: [], ...more });
  /** The run's id once it started, and the ids of the background subagents it started so far. */
  const taskId = (): string => runs().findLast((r) => r.kind === "task")?.id ?? "";
  const subagentIds = (): string[] => [...new Set(runs().filter((r) => r.kind === "subagent").map((r) => r.id))];
  const statusOf = (id: string): string | undefined => runs().findLast((r) => r.id === id)?.status;
  const state = (): Record<string, Record<string, unknown>> => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  return { handler, app, events, agent, live, messages, runs, questions, answered, finished, send, taskId, subagentIds, statusOf, state };
}

const QUEUED = "收到，排在当前运行之后处理。发 /stop 可以停止当前运行。";

test("a run replies on the app channel, and the reply is a message event of the run", async () => {
  const t = setup();
  await t.send("你好", { clientId: "c-1" });
  await until("the run to finish", () => t.finished());

  assert.deepEqual(t.app.texts, ["echo: 你好"]);
  const reply = t.messages().find((m) => m.direction === "out");
  assert.deepEqual([reply?.channel, reply?.text, reply?.runId], ["app", "echo: 你好", t.taskId()]);
});

/** Keeps the WARN lines about empty results that the handler logs while the test runs (they go to console.error). */
function keepWarnings(t: { after(fn: () => void): void }): string[] {
  const warned: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => {
    const line = args.join(" ");
    if (line.includes(" WARN ") && line.includes("empty result")) warned.push(line);
  };
  t.after(() => (console.error = error));
  return warned;
}

const NO_ANSWER = "这次没有得到回答，请再发一次。";

test("an empty result of a run that did nothing says that no answer came, and logs a WARN with the run's facts", async (t) => {
  const warned = keepWarnings(t);
  const h = setup({ turn: async () => "" });
  await h.send("法国大革命哪年开始");
  await until("the run to finish", () => h.finished());

  assert.deepEqual(h.app.texts, [NO_ANSWER]);
  assert.equal(warned.length, 1, warned.join("\n"));
  assert.match(warned[0] ?? "", new RegExp(`empty result run=${h.taskId()} model=\\S+ tools=0 output_tokens=0$`));
});

test("a result of only whitespace is an empty result too", async (t) => {
  const warned = keepWarnings(t);
  const h = setup({ turn: async () => "  \n\t " });
  await h.send("你好");
  await until("the run to finish", () => h.finished());

  assert.deepEqual(h.app.texts, [NO_ANSWER]);
  assert.equal(warned.length, 1, warned.join("\n"));
});

test("an empty result after a delivery says 完成。, and still logs a WARN", async (t) => {
  const warned = keepWarnings(t);
  put("notes/delivered.md", "正文");
  const h = setup({
    turn: async (_prompt, _signal, turn) => {
      assert.match(await callTool(turn.options, "deliver", { path: "notes/delivered.md" }), /Delivered/);
      return "";
    },
  });
  await h.send("把笔记发给我");
  await until("the run to finish", () => h.finished());

  assert.deepEqual(h.app.texts, ["完成。"]);
  assert.equal(h.app.files.length, 1);
  assert.equal(warned.length, 1, warned.join("\n"));
});

test("an empty result after a written file says 完成。, and still logs a WARN", async (t) => {
  const warned = keepWarnings(t);
  const h = setup({
    turn: async (_prompt, _signal, turn) => {
      await wrote(turn, "notes/written.md", "正文");
      return "";
    },
  });
  await h.send("记一笔");
  await until("the run to finish", () => h.finished());

  assert.equal(h.app.texts.length, 1);
  assert.match(h.app.texts[0] ?? "", /^完成。/);
  assert.equal(warned.length, 1, warned.join("\n"));
});

test("an empty second turn of a run whose first turn used a tool says 完成。, and logs a WARN with its tool calls", async (t) => {
  const warned = keepWarnings(t);
  const hold = held();
  let turns = 0;
  const h = setup({
    turn: (prompt, signal, live) => {
      turns++;
      if (turns > 1) return Promise.resolve("");
      live.emit(toolCalls([{ name: "Read", input: { file_path: "notes/a.md" } }]));
      return hold.turn(prompt, signal, live);
    },
  });
  await h.send("查一下");
  await until("the first turn to start", () => hold.waiting === 1);
  await h.send("再说一句", { clientId: "c-2" });
  hold.release("第一轮");
  await until("the run to finish", () => h.finished());

  assert.deepEqual(h.app.texts, ["第一轮", "完成。"]);
  assert.equal(h.agent.prompts.length, 2, "one run, two turns");
  assert.equal(warned.length, 1, warned.join("\n"));
  assert.match(warned[0] ?? "", /tools=1 output_tokens=0$/);
});

test("a command is answered at once, during a run too", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("/help");
  await t.send("/model");
  assert.match(t.app.texts[0] ?? "", /^Alfred 调研助手/);
  assert.match(t.app.texts[1] ?? "", /^当前模型：/);

  await t.send("查一下");
  await until("the run to start", () => hold.waiting === 1);
  await t.send("/status");
  assert.match(t.app.texts.at(-1) ?? "", /运行：\w{6}，进行中/, "the status shows the run");

  hold.release("好了");
  await until("the run to finish", () => t.finished());
});

test("/status gives this month's external spend on a line of its own, apart from the caps' figures", async () => {
  const { EXTERNAL_SPEND_LOG, appendExternalSpend } = await import("../spend.ts");
  fs.rmSync(EXTERNAL_SPEND_LOG, { force: true });
  const t = setup({ turn: async () => "好" });
  await t.send("/status");
  const lineOf = (text: string) => text.split("\n").find((l) => l.startsWith("本月外部花费"));
  assert.equal(lineOf(t.app.texts.at(-1) ?? ""), "本月外部花费（估算，不计入上限）：$0.000");

  const call = { runId: "r1", server: "img", tool: "generate", units: 1, usd: 0.04, estimated: true as const };
  appendExternalSpend({ ...call, at: new Date().toISOString() });
  appendExternalSpend({ ...call, at: new Date(2020, 0, 15).toISOString() });
  await t.send("/status");
  const text = t.app.texts.at(-1) ?? "";
  assert.equal(lineOf(text), "本月外部花费（估算，不计入上限）：$0.040", "only this month's calls");
  assert.match(text, /^累计花费：.*上限/m, "the caps' line is unchanged and does not hold it");
  fs.rmSync(EXTERNAL_SPEND_LOG, { force: true });
});

test("a message during a run steers it: no text is sent for it, and the same run answers it", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("查 VPS 价格");
  await until("the run to start", () => hold.waiting === 1);
  await t.send("只看便宜的", { clientId: "c-2" });

  assert.deepEqual(t.app.texts, [], "nothing is said about the steered message");
  assert.equal(t.messages().find((m) => m.text === "只看便宜的")?.runId, t.taskId(), "recorded with the run's id");
  hold.release("第一轮");
  await until("the second turn", () => hold.waiting === 1);
  hold.release("第二轮");
  await until("the run to finish", () => t.finished());

  assert.deepEqual(t.app.texts, ["第一轮", "第二轮"]);
  assert.deepEqual(t.agent.prompts, ["查 VPS 价格", "只看便宜的"], "one run, two messages");
});

test("a dictated message that steers a run carries the spoken-style line; a typed one does not", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("查 VPS 价格");
  await until("the run to start", () => hold.waiting === 1);
  await t.send("只看便宜的", { clientId: "c-2", input: "voice" });
  hold.release("第一轮");
  await until("the second turn", () => hold.waiting === 1);
  hold.release("第二轮");
  await until("the run to finish", () => t.finished());

  const [typed, dictated] = t.agent.prompts;
  assert.equal(typed, "查 VPS 价格", "the typed message is unchanged");
  assert.match(dictated ?? "", /^The owner dictated this message .*\n\n只看便宜的$/s, "the steered prompt is the line, then the text");
});

test("two messages in a row during a run get no text until the run's own reply", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("查 VPS 价格");
  await until("the run to start", () => hold.waiting === 1);
  await t.send("只看便宜的", { clientId: "c-2" });
  await t.send("再看看美国的", { clientId: "c-3" });
  assert.deepEqual(t.app.texts, [], "nothing is said while the messages are taken into the run");

  hold.release("第一轮");
  await until("the second turn", () => hold.waiting === 1);
  assert.deepEqual(t.app.texts, ["第一轮"]);
  hold.release("第二轮");
  await until("the third turn", () => hold.waiting === 1);
  hold.release("第三轮");
  await until("the run to finish", () => t.finished());
  assert.deepEqual(t.app.texts, ["第一轮", "第二轮", "第三轮"]);
});

test("a message that arrives once the run has stopped taking input is queued and answered by the next run, not lost", async (ctx) => {
  let release = (): void => {};
  const finishing = new Promise<void>((resolve) => (release = resolve));
  ctx.after(() => release());
  const t = setup({
    interruptMs: 20,
    // Ignores the interrupt and the abort: the run has closed its input when the late message comes, and is still live.
    turn: async (prompt) => {
      if (prompt !== "长任务") return `echo: ${prompt}`;
      await finishing;
      return "长任务完成";
    },
  });
  await t.send("长任务");
  await until("the turn to start", () => t.agent.prompts.length === 1);
  const runId = t.taskId();

  assert.equal(await t.handler.stopRun(runId), true);
  await until("the abort", () => t.agent.signals[0]?.aborted === true);
  await t.send("晚到的消息", { clientId: "c-late" });
  assert.deepEqual(t.app.texts, ["已停止当前运行。", QUEUED], "the late message is queued, with its reply");

  release();
  await until("the next task to finish", () => t.finished(2));
  assert.match(t.agent.prompts.at(-1) ?? "", /晚到的消息/);
  assert.match(t.app.texts.at(-1) ?? "", /晚到的消息/);
});

test("every message is recorded with its files, client id and run", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  const image = { path: "inbox/2026-10-25/image-083110.jpg", kind: "image" as const };

  await t.send("", { files: [image], clientId: "c-3a" });
  assert.match(t.app.texts[0] ?? "", /^已保存 inbox\/2026-10-25\/image-083110\.jpg，告诉我要怎么处理。/);

  await t.send("看看这张图", { clientId: "c-3" });
  await until("the run to start", () => hold.waiting === 1);
  assert.match(t.agent.prompts[0] ?? "", /^Attached files \(workspace paths\):\n- inbox\/2026-10-25\/image-083110\.jpg\n\n看看这张图$/);
  await t.send("再补一句", { clientId: "c-4" });
  hold.release("看到了");
  await until("the second turn", () => hold.waiting === 1);
  hold.release("补充收到");
  await until("the run to finish", () => t.finished());

  const runId = t.runs().find((r) => r.kind === "task")?.id;
  assert.ok(runId);
  const view = t.messages().map((m) => [m.channel, m.direction, m.text, m.files.map((f) => f.path), m.clientId, m.runId]);
  assert.deepEqual(view, [
    ["app", "in", "", [image.path], "c-3a", undefined],
    ["app", "out", t.app.texts[0], [], undefined, undefined],
    ["app", "in", "看看这张图", [], "c-3", runId],
    ["app", "in", "再补一句", [], "c-4", runId],
    ["app", "out", "看到了", [], undefined, runId],
    ["app", "out", "补充收到", [], undefined, runId],
  ]);
  assert.deepEqual(t.messages()[0]?.files, [image]);
});

test("files of a message are attached to the next message, and a message of only files is answered with the saved line", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  const brief = { path: "inbox/2026-10-25/brief.pdf", kind: "file" as const };

  await t.send("", { files: [brief], clientId: "c-f1" });
  assert.deepEqual(t.app.texts, [`已保存 ${brief.path}，告诉我要怎么处理。`]);

  await t.send("看看这份", { clientId: "c-f2" });
  await until("the run to start", () => hold.waiting === 1);
  assert.match(t.agent.prompts[0] ?? "", /^Attached files \(workspace paths\):\n- inbox\/2026-10-25\/brief\.pdf\n\n看看这份$/);
  hold.release("看完了");
  await until("the run to finish", () => t.finished());

  const inbound = t.messages().filter((m) => m.direction === "in");
  assert.deepEqual(
    inbound.map((m) => [m.channel, m.text, m.files, m.clientId]),
    [
      ["app", "", [brief], "c-f1"],
      ["app", "看看这份", [], "c-f2"],
    ],
  );
});

test("a command and what it replies are recorded without a run", async () => {
  const t = setup();
  await t.send("/help", { clientId: "c-5" });

  const [request, response, ...rest] = t.messages();
  assert.equal(rest.length, 0);
  assert.deepEqual([request?.channel, request?.direction, request?.text, request?.clientId, request?.runId], ["app", "in", "/help", "c-5", undefined]);
  assert.deepEqual([response?.channel, response?.direction, response?.runId], ["app", "out", undefined]);
});

test("a reply the channel refuses is recorded with its error and logged; the run still ends done and nothing is noted later", async () => {
  const t = setup();
  t.app.state.refusing = true;
  await t.send("写好了就告诉我");
  await until("the run to finish", () => t.finished());

  const failed = t.messages().find((m) => m.direction === "out");
  assert.equal(failed?.text, "echo: 写好了就告诉我");
  assert.equal(failed?.error, "the channel refused the message");
  assert.ok(failed?.runId);
  assert.deepEqual(t.app.texts, []);
  assert.equal(t.statusOf(t.taskId()), "done");
  assert.equal(readRunFile(t.taskId())?.undelivered, undefined, "nothing is recorded on the run's card");

  t.app.state.refusing = false;
  await t.send("/status");
  assert.equal(t.app.texts.length, 1, "no note about the reply that did not arrive");
  assert.match(t.app.texts[0] ?? "", /^模型：/);
});

test("messages are taken in arrival order: the first starts the run, the others steer it", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await Promise.all([t.send("第一条"), t.send("第二条", { clientId: "c-6" }), t.send("第三条"), t.send("第四条", { clientId: "c-7" })]);

  assert.deepEqual(
    t.messages().filter((m) => m.direction === "in").map((m) => m.text),
    ["第一条", "第二条", "第三条", "第四条"],
  );
  const runId = t.runs().find((r) => r.kind === "task")?.id;
  assert.deepEqual(
    t.messages().filter((m) => m.direction === "in").map((m) => m.runId),
    [runId, runId, runId, runId],
    "the first started the run, the others steered it",
  );
  assert.deepEqual(t.app.texts, [], "no text for the steered messages");
  await until("the run to start", () => hold.waiting === 1);
  hold.release("1");
  await until("the next turn", () => hold.waiting === 1);
  hold.release("2");
  await until("the next turn", () => hold.waiting === 1);
  hold.release("3");
  await until("the last turn", () => hold.waiting === 1);
  hold.release("4");
  await until("the run to finish", () => t.finished());
});

test("stopRun stops the live run and says so; an unknown id stops nothing", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  assert.equal(await t.handler.stopRun("k7m2qa"), false, "nothing runs yet");

  await t.send("长任务");
  await until("the run to start", () => hold.waiting === 1);
  const runId = t.runs().find((r) => r.kind === "task")?.id ?? "";

  assert.equal(await t.handler.stopRun("k7m2qa"), false);
  assert.deepEqual(t.app.texts, [], "an unknown id sends nothing");
  assert.equal(await t.handler.stopRun(runId), true);
  assert.deepEqual(t.app.texts, ["已停止当前运行。"]);

  await until("the run to stop", () => t.runs().some((r) => r.id === runId && r.status === "stopped"));
  assert.equal(await t.handler.stopRun(runId), false, "the run is over");
});

test("/stop <run id> goes through stopRun", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("长任务");
  await until("the run to start", () => hold.waiting === 1);
  const runId = t.runs().find((r) => r.kind === "task")?.id ?? "";

  await t.send("/stop zzzzzz");
  assert.deepEqual(t.app.texts, ["没有进行中或排队的运行 zzzzzz。发 /status 查看。"]);
  await t.send(`/stop ${runId}`);
  assert.deepEqual(t.app.texts.at(-1), "已停止当前运行。");
  await until("the run to stop", () => t.runs().some((r) => r.id === runId && r.status === "stopped"));
});

test("messages that arrive once the task takes no more input are queued, and start the next task together", async () => {
  const t = setup();
  let release = () => {};
  t.app.state.hold = new Promise<void>((resolve) => (release = resolve));
  await t.send("第一个任务");
  await until("the final reply to be on its way", () => t.app.state.waiting);

  await t.send("补充任务");
  await t.send("第二条");
  assert.deepEqual(t.app.texts, [QUEUED, QUEUED]);
  assert.deepEqual(
    t.messages().filter((m) => m.direction === "in").map((m) => [m.channel, m.text, m.runId]),
    [["app", "第一个任务", t.runs()[0]?.id], ["app", "补充任务", undefined], ["app", "第二条", undefined]],
    "a queued message belongs to no run yet",
  );

  release();
  await until("the second task to finish", () => t.finished(2));
  assert.deepEqual(t.app.texts, [QUEUED, QUEUED, "echo: 第一个任务", "echo: 补充任务\n\n---\n\n第二条"]);
  assert.equal(t.messages().filter((m) => m.direction === "in").length, 3, "the queued messages are not recorded again when their task starts");
});

test("the notice for rules a run changed is recorded with the run that changed them", async () => {
  const writesRules = async (prompt: string) => {
    fs.mkdirSync(path.join(tmp, "workspace", "notes"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "workspace", "notes", "ALFRED.md"), `rules ${prompt}`);
    return "写好了";
  };
  const t = setup({ turn: writesRules });
  await t.send("加一条规则");
  await until("the run to finish", () => t.finished());
  await until("the notice", () => t.app.texts.length === 2);

  assert.deepEqual(t.app.texts, ["写好了", "已新建 notes/ALFRED.md"]);
  const notice = t.messages().find((m) => m.text.startsWith("已新建"));
  assert.equal(notice?.channel, "app");
  assert.equal(notice?.runId, t.runs()[0]?.id, "the notice belongs to the run that changed the rules");
});

/** The owner saves the root ALFRED.md in the app, as the rules.save command does: against the version they read. */
function ownerSavesRules(text: string): void {
  const workspace = path.join(tmp, "workspace");
  const current = readRulesForOwner(workspace);
  assert.ok(current, "the file is within the read cap");
  assert.equal(saveRules(workspace, { type: "rules.save", text, version: current.version }).ok, true);
}

/** Texts the app got that announce a change of rules or skills. */
const rulesNotices = (texts: string[]): string[] => texts.filter((text) => /^已(新建|更新|移除) /.test(text));

test("an owner's save of ALFRED.md while a run is live is not reported as the run's change", async () => {
  let runs = 0;
  const t = setup({
    turn: async (prompt) => {
      if (runs++ === 0) ownerSavesRules("# 主人在 app 里改的规则\n");
      return `echo: ${prompt}`;
    },
  });
  await t.send("跑着的时候我改了规则");
  await until("the first run to finish", () => t.finished());
  // A second run starts only once the first has ended, notice included, so its reply comes after any notice of the first.
  await t.send("再来一个");
  await until("the second run to finish", () => t.finished(2));

  assert.equal(fs.readFileSync(path.join(tmp, "workspace", "ALFRED.md"), "utf8"), "# 主人在 app 里改的规则\n");
  assert.deepEqual(rulesNotices(t.app.texts), []);
  assert.ok(t.app.texts.includes("echo: 跑着的时候我改了规则"));
});

test("a run that also changes ALFRED.md after the owner's save still reports it, and so does one that changes it alone", async () => {
  const rulesFile = path.join(tmp, "workspace", "ALFRED.md");
  const afterOwner = setup({
    turn: async () => {
      ownerSavesRules("# 主人的规则\n");
      fs.writeFileSync(rulesFile, "# Alfred 又改了一次\n");
      return "写好了";
    },
  });
  await afterOwner.send("先让主人改，再自己改");
  await until("the run to finish", () => afterOwner.finished());
  await until("the notice", () => afterOwner.app.texts.length === 2);
  assert.deepEqual(afterOwner.app.texts, ["写好了", "已更新 ALFRED.md"]);
  assert.equal(afterOwner.messages().find((m) => m.text === "已更新 ALFRED.md")?.runId, afterOwner.runs()[0]?.id);

  const alone = setup({
    turn: async () => {
      fs.writeFileSync(rulesFile, "# 只有 Alfred 改了\n");
      return "写好了";
    },
  });
  await alone.send("自己改");
  await until("the run to finish", () => alone.finished());
  await until("the notice", () => alone.app.texts.length === 2);
  assert.deepEqual(alone.app.texts, ["写好了", "已更新 ALFRED.md"]);
});

// --- The owner's memory edits and the handler's memory lock ---------------------

const memoryFolder = path.join(tmp, "workspace", "memory");
const memoryTrash = path.join(tmp, "workspace", ".trash", "memory");

/** The memory commands on `handler`, waiting `lockWaitMs` for a scan; the memory folder and its trash are emptied after the test. */
function memoryOn(t: ReturnType<typeof setup>, lockWaitMs: number) {
  const clean = () => {
    fs.rmSync(memoryFolder, { recursive: true, force: true });
    fs.rmSync(memoryTrash, { recursive: true, force: true });
  };
  clean();
  fs.mkdirSync(memoryFolder, { recursive: true });
  cleanups.push(async () => clean());
  return memoryCommands(t.handler, { workspace: path.join(tmp, "workspace"), lockWaitMs });
}

const newMemory = (name: string) => ({ type: "memory.create" as const, name, description: "A fact.", kind: "user" as const, body: "Body." });
const memoryFilesNow = () => fs.readdirSync(memoryFolder).filter((file) => file !== "MEMORY.md").sort();

test("a memory scan that holds the handler's memory lock refuses the owner's memory commands with 409 and nothing changes, and they work when it lets go", async () => {
  const t = setup();
  const commands = memoryOn(t, 0);
  const made = await commands.create(newMemory("Before the scan"));
  assert.ok(made.ok);
  const { memory } = made.ok ? (made.body as { memory: { file: string; version: string } }) : { memory: { file: "", version: "" } };
  const before = fs.readFileSync(path.join(memoryFolder, memory.file), "utf8");

  const scan = new MemoryLock(MEMORY_LOCK_FILE);
  assert.ok(scan.tryAcquire("scan"), "a memory scan holds the lock");
  try {
    const refused = [
      await commands.create(newMemory("During the scan")),
      await commands.update({ type: "memory.update", file: memory.file, version: memory.version, name: "Changed", description: "", kind: "user", body: "Changed." }),
      await commands.delete({ type: "memory.delete", file: memory.file, version: memory.version }),
    ];
    for (const reply of refused) {
      assert.equal(reply.ok, false);
      if (!reply.ok) {
        assert.equal(reply.status, 409);
        assert.match(reply.error, /tidying memory.*try again shortly/);
      }
    }
    assert.deepEqual(memoryFilesNow(), [memory.file], "nothing was added or moved");
    assert.equal(fs.readFileSync(path.join(memoryFolder, memory.file), "utf8"), before, "nothing was changed");
    assert.equal(scan.current()?.holder, "scan", "and the lock is still the scan's");
  } finally {
    scan.release();
  }

  const updated = await commands.update({ type: "memory.update", file: memory.file, version: memory.version, name: "Changed", description: "", kind: "user", body: "Changed." });
  assert.equal(updated.ok, true, "the same update goes through once the scan has let go");
  assert.equal(new MemoryLock(MEMORY_LOCK_FILE).current(), undefined, "a command leaves the lock as it found it");
});

test("a command waits for a scan that ends within its wait, and goes through", async () => {
  const t = setup();
  const commands = memoryOn(t, 3000);
  const scan = new MemoryLock(MEMORY_LOCK_FILE);
  assert.ok(scan.tryAcquire("scan"));
  const pending = commands.create(newMemory("After the scan"));
  await sleep(100);
  assert.deepEqual(memoryFilesNow(), [], "it waits");
  scan.release();
  const reply = await pending;
  assert.equal(reply.ok, true);
  assert.deepEqual(memoryFilesNow(), ["after-the-scan.md"], "its memory is there");
});

test("a running task holds no memory lock: the owner's memory commands run beside it, and a scan can take the lock", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  const commands = memoryOn(t, 0);
  await t.send("查一下");
  await until("the run to start", () => hold.waiting === 1);
  const probe = new MemoryLock(MEMORY_LOCK_FILE);
  assert.equal(probe.current(), undefined, "the run holds no memory lock");

  const made = await commands.create(newMemory("Beside the run"));
  assert.equal(made.ok, true, "a create beside the run's lock");
  const { memory } = made.ok ? (made.body as { memory: { file: string; version: string } }) : { memory: { file: "", version: "" } };
  const updated = await commands.update({ type: "memory.update", file: memory.file, version: memory.version, name: "Edited", description: "", kind: "user", body: "Edited." });
  assert.equal(updated.ok, true, "an update beside it");
  const next = updated.ok ? (updated.body as { memory: { version: string } }).memory.version : "";
  assert.deepEqual(await commands.delete({ type: "memory.delete", file: memory.file, version: next }), { ok: true, body: { deleted: true } }, "a delete beside it");
  assert.equal(probe.current(), undefined, "the commands left the lock free");
  assert.equal(probe.tryAcquire("scan"), true, "so a scan's write step can take it beside the run");
  probe.release();

  hold.release("好了");
  await until("the run to finish", () => t.finished());
  assert.equal(probe.current(), undefined, "and the lock is still free when the run ends");
});

test("the note about a run a restart cut short comes with the next message, is recorded after it, and is said only once", async () => {
  const hold = held();
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  const first = setup({ turn: hold.turn, stateFile });
  await first.send("长任务");
  await until("the run to start", () => hold.waiting === 1);
  await first.handler.shutdown();
  await until("the run to be lost", () => first.runs().some((r) => r.kind === "task" && r.status === "lost"));

  const second = setup({ stateFile });
  await second.send("/status");
  assert.match(second.app.texts[0] ?? "", /^Alfred 重启时中断了 1 个运行：「长任务」/);
  assert.match(second.app.texts[1] ?? "", /^模型：/);
  const [inbound, note, reply] = second.messages().slice(-3);
  assert.deepEqual([inbound?.direction, inbound?.text], ["in", "/status"], "the message is recorded before the note it triggered");
  assert.deepEqual([note?.direction, note?.channel], ["out", "app"]);
  assert.match(note?.text ?? "", /^Alfred 重启时中断了 1 个运行/);
  assert.match(reply?.text ?? "", /^模型：/);
  await second.send("/help");
  assert.match(second.app.texts[2] ?? "", /^Alfred 调研助手/, "the note was said once");
});


test("the main agent's text is published as message.delta, one event for the deltas of a block that come together, with one stream id for each text block", async () => {
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      turn.emit(messageStart("msg_a"));
      turn.emit(blockStart(0, "thinking"));
      turn.emit(streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想一想" } }));
      turn.emit(blockStart(1, "text"));
      turn.emit(textDelta(1, "你"));
      turn.emit(textDelta(1, "好，"));
      turn.emit(textDelta(1, ""));
      turn.emit(blockStart(2, "tool_use"));
      turn.emit(streamEvent({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"query":' } }));
      turn.emit(streamEvent({ type: "message_stop" }));
      turn.emit(messageStart("msg_b"));
      turn.emit(blockStart(0, "text"));
      turn.emit(textDelta(0, "再"));
      turn.emit(textDelta(0, "见"));
      turn.emit(blockStart(1, "text"));
      turn.emit(textDelta(1, "。"));
      return "你好，再见。";
    },
  });
  await t.send("打个招呼");
  await until("the run to finish", () => t.finished());

  const runId = t.taskId();
  assert.deepEqual(
    t.live.map((e) => (e.type === "message.delta" ? [e.data.runId, e.data.streamId, e.data.text] : [e.type])),
    [
      [runId, "msg_a.1", "你好，"],
      [runId, "msg_b.0", "再见"],
      [runId, "msg_b.1", "。"],
    ],
    "thinking, tool input and empty deltas are not streamed; a block keeps its id and the next one has another",
  );
  assert.deepEqual(t.app.texts, ["你好，再见。"], "the reply is sent as before");
  assert.ok(t.events.readSince(0).every((e) => e.type === "message.created" || e.type === "run.updated"), "no delta is stored");
});

test("a block's text goes out when the delta window ends, while the block goes on, and before the step of a tool call after it", async () => {
  let deltasBefore = -1;
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      turn.emit(messageStart("msg_a"));
      turn.emit(blockStart(0, "text"));
      turn.emit(textDelta(0, "先"));
      turn.emit(textDelta(0, "查"));
      await until("the window to publish the text so far", () => t.live.some((e) => e.type === "message.delta"));
      deltasBefore = t.live.filter((e) => e.type === "message.delta").length;
      turn.emit(textDelta(0, "一下"));
      turn.emit(toolCalls([{ name: "WebSearch", input: { query: "天气" } }]));
      return "先查一下";
    },
  });
  await t.send("天气");
  await until("the run to finish", () => t.finished());

  assert.equal(deltasBefore, 1, "the first two deltas went out together, with no block end");
  assert.deepEqual(
    t.live.flatMap((e) => (e.type === "message.delta" ? [["delta", e.data.text]] : e.type === "run.step" ? [["step"]] : [])),
    [["delta", "先查"], ["delta", "一下"], ["step"]],
  );
});

test("a subagent's stream events publish nothing, and do not disturb the main agent's stream id", async () => {
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      turn.emit({ type: "system", subtype: "task_started", task_id: "fg-1", tool_use_id: "toolu_fg", subagent_type: "researcher", description: "查价格", task_type: "local_agent" });
      const background = await startBackground(turn, 1);
      turn.emit(messageStart("msg_main"));
      turn.emit(blockStart(0, "text"));
      turn.emit(textDelta(0, "主"));
      turn.emit(messageStart("msg_sub", "toolu_fg"));
      turn.emit(blockStart(0, "text", "toolu_fg"));
      turn.emit(textDelta(0, "前台子代理的话", "toolu_fg"));
      turn.emit(messageStart("msg_bg", background.toolUseId));
      turn.emit(blockStart(0, "text", background.toolUseId));
      turn.emit(textDelta(0, "后台子代理的话", background.toolUseId));
      turn.emit(textDelta(0, "代理"));
      turn.emit(taskNotification(background.agentId));
      return "主代理";
    },
  });
  await t.send("派活");
  await until("the run to finish", () => t.finished());

  assert.deepEqual(
    t.live.map((e) => (e.type === "message.delta" ? [e.data.streamId, e.data.text] : [e.type])),
    [["msg_main.0", "主"], ["msg_main.0", "代理"]],
  );
});

test("every step publishes run.step with its recorder's run id: the task's, a foreground subagent's and a background subagent's", async () => {
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      const background = await startBackground(turn, 1);
      turn.emit(toolCalls([{ name: "WebSearch", input: { query: "vps 价格" } }]));
      turn.emit({ type: "system", subtype: "task_started", task_id: "fg-1", tool_use_id: "toolu_fg", subagent_type: "researcher", description: "查价格", task_type: "local_agent" });
      turn.emit(toolCalls([{ name: "Read", input: { file_path: "notes/a.md" } }], "toolu_fg"));
      turn.emit(toolCalls([{ name: "WebFetch", input: { url: "https://example.com/pricing" } }], background.toolUseId));
      turn.emit(taskNotification(background.agentId));
      return "好了";
    },
  });
  await t.send("查价格");
  await until("the run to finish", () => t.finished());
  await until("the subagent's run to finish", () => t.subagentIds().every((id) => t.statusOf(id) === "done"));

  const taskId = t.taskId();
  const [subId] = t.subagentIds();
  assert.ok(subId);
  const steps = t.live.flatMap((e) => (e.type === "run.step" ? [[e.data.runId, e.data.step] as const] : []));
  assert.deepEqual(
    steps.map(([runId, step]) => [runId === taskId ? "task" : runId === subId ? "background" : runId, step.tool, step.detail, step.agent]),
    [
      ["task", "WebSearch", "vps 价格", undefined],
      ["task", "Read", "notes/a.md", "researcher"],
      ["background", "WebFetch", "https://example.com/pricing", undefined],
    ],
  );
  assert.deepEqual(
    steps.filter(([runId]) => runId === taskId).map(([, step]) => step),
    readRunFile(taskId)?.steps,
    "the task's steps are exactly those on its card",
  );
  assert.deepEqual(steps.filter(([runId]) => runId === subId).map(([, step]) => step), readRunFile(subId)?.steps);
});

test("stopping interrupts the current turn instead of aborting the run, and the turn sends no reply", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("长任务");
  await until("the run to start", () => hold.waiting === 1);
  const runId = t.taskId();

  assert.equal(await t.handler.stopRun(runId), true);
  assert.equal(t.agent.calls.interrupt, 1);
  assert.equal(t.agent.signals[0]?.aborted, false, "the run is not aborted");
  assert.deepEqual(t.app.texts, ["已停止当前运行。"]);
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  assert.equal(t.agent.signals[0]?.aborted, false, "not aborted afterwards either");
  assert.deepEqual(t.app.texts, ["已停止当前运行。"], "neither the interrupted turn's text nor an error line");
  assert.ok(!t.messages().some((m) => m.text.includes("执行出错") || m.text.includes("出错了")));
  assert.equal(t.runs().findLast((r) => r.id === runId)?.costUsd, 0.02, "the turn's spend is accounted");
  assert.equal(await t.handler.stopRun(runId), false, "the run is over");
});

test("an interrupt that lands before the model did anything is a stop, not a failed resume", async () => {
  const first = held();
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  const t = setup({ turn: first.turn, stateFile });
  await t.send("第一个");
  await until("the first run to start", () => first.waiting === 1);
  first.release("好了");
  await until("the first run to finish", () => t.finished());

  // The second run resumes the first one's session; its interrupted result counts no turns.
  const second = held(INTERRUPTED_EARLY);
  const u = setup({ turn: second.turn, stateFile });
  await u.send("第二个");
  await until("the second run to start", () => second.waiting === 1);
  assert.equal(await u.handler.stopRun(u.taskId()), true);
  await until("the second run to stop", () => u.statusOf(u.taskId()) === "stopped");

  assert.deepEqual(u.app.texts, ["已停止当前运行。"], "no new session, no error");
  assert.deepEqual(u.agent.prompts, ["第二个"], "the message was not sent again");
});

test("a stop keeps the messages already handed to the run: the next turn answers them", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("第一条");
  await until("the first turn", () => hold.waiting === 1);
  await t.send("补充一条", { clientId: "c-9" });
  assert.deepEqual(t.app.texts, []);
  const runId = t.taskId();

  assert.equal(await t.handler.stopRun(runId), true);
  await until("the follow-up's turn", () => hold.waiting === 1 && t.agent.prompts.length === 2);
  hold.release("补充的答复");
  await until("the run to finish", () => t.finished());

  assert.deepEqual(t.agent.prompts, ["第一条", "补充一条"]);
  assert.deepEqual(t.app.texts, ["已停止当前运行。", "补充的答复"]);
  assert.equal(t.statusOf(runId), "done", "the interrupted turn was not its last");
  assert.equal(t.agent.signals[0]?.aborted, false);
});

test("a stop keeps the messages queued behind the run: they start the next task", async () => {
  const t = setup();
  let release = () => {};
  t.app.state.hold = new Promise<void>((resolve) => (release = resolve));
  await t.send("第一个任务");
  await until("the final reply to be on its way", () => t.app.state.waiting);
  await t.send("排队的消息");
  assert.deepEqual(t.app.texts, [QUEUED]);

  assert.equal(await t.handler.stopRun(t.taskId()), true);
  assert.deepEqual(t.app.texts, [QUEUED, "已停止当前运行。"], "nothing is said about dropped messages");
  release();
  await until("the next task to finish", () => t.finished(2));
  assert.deepEqual(t.app.texts, [QUEUED, "已停止当前运行。", "echo: 第一个任务", "echo: 排队的消息"]);
});

test("a stop leaves background subagents running and names them in the reply; the run goes on until they report", async () => {
  const hold = held();
  const t = setup({
    turn: async (prompt, signal, turn) => {
      await startBackground(turn, 1);
      await startBackground(turn, 2);
      return hold.turn(prompt, signal, turn);
    },
  });
  await t.send("派两个后台任务");
  await until("both subagents to be running", () => t.subagentIds().length === 2 && hold.waiting === 1);
  const runId = t.taskId();
  const ids = t.subagentIds();

  assert.equal(await t.handler.stopRun(runId), true);
  const reply = t.app.texts[0] ?? "";
  const named = /^已停止当前运行。后台运行 (\w{6})、(\w{6}) 仍在继续，发 \/stop <id> 停止。$/.exec(reply);
  assert.ok(named, reply);
  assert.deepEqual([named[1], named[2]].sort(), [...ids].sort());
  assert.equal(t.agent.calls.interrupt, 1);

  await until("the interrupted turn to end", () => hold.waiting === 0);
  await sleep(100);
  assert.equal(t.statusOf(runId), "running", "the run goes on");
  for (const id of ids) assert.equal(t.statusOf(id), "running", "so do the subagents");
  assert.deepEqual(t.agent.calls.stopTask, [], "none was stopped");
  assert.equal(t.agent.signals[0]?.aborted, false);
  assert.deepEqual(t.app.texts, [reply], "the interrupted turn said nothing");

  // They report; the report starts a turn of its own, and the run ends as usual.
  t.agent.emit(taskNotification("agent-1"));
  t.agent.emit(taskNotification("agent-2"));
  for (const message of reportTurn("后台任务的报告")) t.agent.emit(message);
  await until("the run to finish", () => t.finished());
  assert.equal(t.statusOf(runId), "done");
  assert.ok((t.app.texts[1] ?? "").startsWith("后台任务的报告"));
});

test("with one background subagent left, the stop reply names that one", async () => {
  const hold = held();
  const t = setup({
    turn: async (prompt, signal, turn) => {
      await startBackground(turn, 1);
      return hold.turn(prompt, signal, turn);
    },
  });
  await t.send("派一个后台任务");
  await until("the subagent to be running", () => t.subagentIds().length === 1 && hold.waiting === 1);
  const [id] = t.subagentIds();

  assert.equal(await t.handler.stopRun(t.taskId()), true);
  assert.deepEqual(t.app.texts, [`已停止当前运行。后台运行 ${id} 仍在继续，发 /stop <id> 停止。`]);
  t.agent.emit(taskNotification("agent-1"));
  for (const message of reportTurn("报告")) t.agent.emit(message);
  await until("the run to finish", () => t.finished());
});

test("if the interrupted turn does not end within the grace period, the run is aborted, and that is logged", async (t) => {
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  t.after(() => (console.error = error));
  const h = setup({ turn: stubborn, interruptMs: 40 });
  await h.send("长任务");
  await until("the turn to start", () => h.agent.prompts.length === 1);
  const runId = h.taskId();

  assert.equal(await h.handler.stopRun(runId), true);
  assert.equal(h.agent.calls.interrupt, 1);
  assert.equal(h.agent.signals[0]?.aborted, false, "the interrupt comes first");
  await until("the abort", () => h.agent.signals[0]?.aborted === true);
  await until("the run to stop", () => h.statusOf(runId) === "stopped");

  assert.match(logged.join("\n"), new RegExp(`run ${runId}: the interrupted turn did not end within 0\\.04s; aborting the run`));
  assert.deepEqual(h.app.texts, ["已停止当前运行。"], "no error line either");
});

test("a compaction the query reports is logged with its run, its session and the token counts it carries", async (t) => {
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  t.after(() => (console.log = log));
  const h = setup({
    turn: async (_prompt, _signal, turn) => {
      turn.emit({ type: "system", subtype: "compact_boundary", session_id: SESSION, uuid: "00000000-0000-4000-8000-000000000001", compact_metadata: { trigger: "auto", pre_tokens: 91234, post_tokens: 12345 } });
      turn.emit({ type: "system", subtype: "compact_boundary", session_id: SESSION, uuid: "00000000-0000-4000-8000-000000000002" });
      return "压缩完成";
    },
  });
  await h.send("读一个很长的文件");
  await until("the run to finish", () => h.finished());

  const runId = h.taskId();
  const lines = logged.filter((line) => line.includes("agent run compacted"));
  assert.equal(lines.length, 2, logged.join("\n"));
  assert.ok(lines[0]?.includes(`agent run compacted run=${runId} session=${SESSION} trigger=auto pre_tokens=91234 post_tokens=12345`), lines[0]);
  assert.ok(lines[1]?.includes(`agent run compacted run=${runId} session=${SESSION} trigger=- pre_tokens=- post_tokens=-`), lines[1]);
});

test("the abort fallback waits 10 s by default", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn });
  await t.send("长任务");
  await until("the turn to start", () => hold.waiting === 1);
  const timers: number[] = [];
  const { setTimeout: set } = globalThis;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 10_000) timers.push(ms);
    return set(fn, ms);
  }) as typeof setTimeout;
  try {
    await t.handler.stopRun(t.taskId());
  } finally {
    globalThis.setTimeout = set;
  }
  assert.deepEqual(timers, [10_000]);
  await until("the run to stop", () => t.finished());
});

test("the abort fallback is dropped when the interrupted turn ends in time", async () => {
  const hold = held();
  const t = setup({ turn: hold.turn, interruptMs: 300 });
  await t.send("长任务");
  await until("the turn to start", () => hold.waiting === 1);
  const runId = t.taskId();

  assert.equal(await t.handler.stopRun(runId), true);
  await until("the run to stop", () => t.statusOf(runId) === "stopped");
  await sleep(450);
  assert.equal(t.agent.signals[0]?.aborted, false, "nothing aborts the run afterwards");
});

// Structured questions: the SDK's AskUserQuestion, answered in a PreToolUse hook (see questions.ts).

const FORMAT_ASK = {
  questions: [
    {
      question: "报告用哪种格式？",
      header: "报告格式",
      multiSelect: false,
      options: [
        { label: "短表格", description: "一张对比表", preview: "<table></table>" },
        { label: "长文章", description: "完整分析" },
      ],
    },
  ],
};
const FORMAT_Q = FORMAT_ASK.questions[0]?.question ?? "";
const VENDORS_ASK = {
  questions: [
    {
      question: "要对比哪些供应商？",
      header: "供应商",
      multiSelect: true,
      options: [
        { label: "Hetzner", description: "欧洲，价格最低" },
        { label: "Vultr", description: "节点多" },
        { label: "DigitalOcean", description: "文档好" },
      ],
    },
  ],
};
const VENDORS_Q = VENDORS_ASK.questions[0]?.question ?? "";

interface Decision {
  permissionDecision: string;
  permissionDecisionReason?: string;
  updatedInput?: { answers?: Record<string, string> };
}

/** The agent calls AskUserQuestion: every PreToolUse hook of the options runs, as in the SDK, and a deny wins. */
async function askTool(
  turn: Turn,
  input: unknown,
  opts: { agentId?: string; signal?: AbortSignal; toolUseId?: string } = {},
): Promise<Decision | undefined> {
  const toolUseId = opts.toolUseId ?? "toolu_ask";
  const event = {
    hook_event_name: "PreToolUse",
    session_id: SESSION,
    transcript_path: "/dev/null",
    cwd: "/",
    tool_name: "AskUserQuestion",
    tool_input: input,
    tool_use_id: toolUseId,
    ...(opts.agentId ? { agent_id: opts.agentId, agent_type: "general-purpose" } : {}),
  };
  const hooks = (turn.options.hooks?.PreToolUse ?? []).flatMap((matcher) => matcher.hooks);
  const outputs = await Promise.all(hooks.map((hook) => hook(event as never, toolUseId, { signal: opts.signal ?? new AbortController().signal })));
  const decisions = outputs.flatMap((out) => {
    const specific = "hookSpecificOutput" in out ? (out.hookSpecificOutput as Decision | undefined) : undefined;
    return specific?.permissionDecision ? [specific] : [];
  });
  return decisions.find((d) => d.permissionDecision === "deny") ?? decisions[0];
}

/** A turn that asks `input` once, records the hook's decision and ends as the SDK does when the call was denied by a stop. */
function asking(input: unknown, decisions: (Decision | undefined)[]): TurnFn {
  return async (_prompt, _signal, turn) => {
    const decision = await askTool(turn, input);
    decisions.push(decision);
    return decision?.permissionDecision === "deny" ? INTERRUPTED : "问完了";
  };
}

const idOfOpenQuestion = (t: ReturnType<typeof setup>): string => t.questions().at(-1)?.id ?? "";

test("a question is recorded and held until it is answered, with no text sent: the event is the delivery; the tool call then gets the answers", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  await t.send("出一份报告");
  await until("the question", () => t.questions().length === 1);

  const [asked] = t.questions();
  assert.ok(asked);
  assert.match(asked.id, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(asked.runId, t.taskId());
  assert.deepEqual(asked.questions, [
    {
      question: FORMAT_Q,
      header: "报告格式",
      options: [
        { label: "短表格", description: "一张对比表" },
        { label: "长文章", description: "完整分析" },
      ],
      multiSelect: false,
    },
  ]);
  assert.deepEqual(t.app.texts, []);
  assert.deepEqual(t.messages().map((m) => [m.direction, m.text]), [["in", "出一份报告"]], "no message for the question");

  await sleep(100);
  assert.deepEqual(decisions, [], "the call is held while the question is open");
  assert.equal(t.runs().findLast((r) => r.kind === "task")?.status, "running");

  assert.equal(await t.handler.answerQuestion(asked.id, { [FORMAT_Q]: "长文章" }), true);
  await until("the call to be allowed", () => decisions.length === 1);
  assert.deepEqual(decisions[0], {
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    updatedInput: { ...FORMAT_ASK, answers: { [FORMAT_Q]: "长文章" } },
  });
  assert.deepEqual(t.answered(), [{ id: asked.id, runId: asked.runId, answers: { [FORMAT_Q]: "长文章" } }]);
  await until("the run to finish", () => t.finished());
  assert.equal(t.app.texts.at(-1), "问完了");
  assert.equal(await t.handler.answerQuestion(asked.id, { [FORMAT_Q]: "短表格" }), false, "it is answered once");
  assert.equal(t.answered().length, 1);
});

test("a plain message answers the question as free text, even a bare number; it is recorded with the run id and does not steer the run", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(VENDORS_ASK, decisions) });
  await t.send("对比供应商");
  await until("the question", () => t.questions().length === 1);
  const runId = t.taskId();

  await t.send("1 3");
  await until("the call to be allowed", () => decisions.length === 1);
  assert.deepEqual(decisions[0]?.updatedInput?.answers, { [VENDORS_Q]: "1 3" }, "no option numbers are read");
  assert.deepEqual(t.answered().map((a) => a.answers), [{ [VENDORS_Q]: "1 3" }]);
  const reply = t.messages().find((m) => m.direction === "in" && m.text === "1 3");
  assert.equal(reply?.runId, runId, "recorded with the run id");
  assert.equal(reply?.channel, "app");
  await until("the run to finish", () => t.finished());
  assert.deepEqual(t.agent.prompts, ["对比供应商"], "the reply was not pushed as a follow-up");
  assert.deepEqual(t.app.texts, ["问完了"], "and not acknowledged as one");
});

test("the text is given as the answer to every question of the ask", async () => {
  const decisions: (Decision | undefined)[] = [];
  const both = { questions: [...FORMAT_ASK.questions, ...VENDORS_ASK.questions] };
  const t = setup({ turn: asking(both, decisions) });
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);

  await t.send("1", { clientId: "c-free" });
  await until("the call to be allowed", () => decisions.length === 1);
  assert.deepEqual(decisions[0]?.updatedInput?.answers, { [FORMAT_Q]: "1", [VENDORS_Q]: "1" }, "with several questions, even a number is text");
  const reply = t.messages().find((m) => m.direction === "in" && m.text === "1");
  assert.equal(reply?.runId, t.taskId());
  await until("the run to finish", () => t.finished());
  assert.deepEqual(t.app.texts, ["问完了"], "no acknowledgement either");
});

test("free text answers a single question too, trimmed, and so does a number", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);
  await t.send("7");
  await until("the call to be allowed", () => decisions.length === 1);
  assert.deepEqual(decisions[0]?.updatedInput?.answers, { [FORMAT_Q]: "7" });
  await until("the run to finish", () => t.finished());

  const again: (Decision | undefined)[] = [];
  const u = setup({ turn: asking(FORMAT_ASK, again) });
  await u.send("出报告");
  await until("the question", () => u.questions().length === 1);
  await u.send("  两个都要，先出表格  ");
  await until("the call to be allowed", () => again.length === 1);
  assert.deepEqual(again[0]?.updatedInput?.answers, { [FORMAT_Q]: "两个都要，先出表格" });
  await until("the run to finish", () => u.finished());
});

test("a slash command does not answer the question, and neither does a message with no text", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);

  await t.send("/status");
  await t.send("/help", { clientId: "c-help" });
  await t.send("", { files: [{ path: "inbox/2026-10-26/a.jpg", kind: "image" as const }] });
  assert.match(t.app.texts[0] ?? "", /^模型：/, "/status was answered");
  assert.match(t.app.texts[1] ?? "", /^Alfred 调研助手/, "/help was answered");
  assert.match(t.app.texts.at(-1) ?? "", /^已保存 inbox\/2026-10-26\/a\.jpg/, "a message with only a file was saved");
  assert.deepEqual(decisions, [], "still held");
  assert.deepEqual(t.answered(), []);

  assert.equal(await t.handler.answerQuestion(idOfOpenQuestion(t), { [FORMAT_Q]: "短表格" }), true, "the question was still open");
  await until("the run to finish", () => t.finished());
});

test("question.answer for an unknown question is refused, and a key that is not a question's text is refused and leaves the question open", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  assert.equal(await t.handler.answerQuestion("q-none", { [FORMAT_Q]: "x" }), false, "nothing is open yet");
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);
  const id = idOfOpenQuestion(t);

  assert.equal(await t.handler.answerQuestion("q-other", { [FORMAT_Q]: "x" }), false, "an unknown id");
  await assert.rejects(t.handler.answerQuestion(id, { "不是这个问题": "x" }), (err: unknown) => {
    assert.ok(err instanceof InvalidAnswer);
    assert.match(err.message, /不是这个问题/);
    return true;
  });
  await assert.rejects(t.handler.answerQuestion(id, { [FORMAT_Q]: "x", 多余: "y" }), InvalidAnswer);
  assert.deepEqual(decisions, []);
  assert.deepEqual(t.answered(), []);

  assert.equal(await t.handler.answerQuestion(id, { [FORMAT_Q]: "x" }), true);
  await until("the run to finish", () => t.finished());
  assert.equal(t.answered().length, 1);
});

test("an answer by question.answer may leave a question of the ask unanswered", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking({ questions: [...FORMAT_ASK.questions, ...VENDORS_ASK.questions] }, decisions) });
  await t.send("出报告", { clientId: "c-part" });
  await until("the question", () => t.questions().length === 1);
  await t.handler.answerQuestion(idOfOpenQuestion(t), { [VENDORS_Q]: "Vultr" });
  await until("the run to finish", () => t.finished());
  assert.deepEqual(decisions[0]?.updatedInput?.answers, { [VENDORS_Q]: "Vultr" });
});

test("/stop cancels an open question: it is recorded as cancelled, the call is denied with the reason, and the run ends stopped", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);
  const asked = t.questions()[0];

  await t.send("/stop");
  await until("the call to be denied", () => decisions.length === 1);
  assert.deepEqual(decisions[0], { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The user stopped the run" });
  assert.deepEqual(t.answered(), [{ id: asked?.id, runId: asked?.runId, answers: {}, cancelled: true }]);
  await until("the run to finish", () => t.finished());
  assert.equal(t.statusOf(t.taskId()), "stopped");
  assert.ok(t.app.texts.includes("已停止当前运行。"));
  assert.equal(t.agent.calls.interrupt, 1);
  assert.equal(await t.handler.answerQuestion(asked?.id ?? "", { [FORMAT_Q]: "x" }), false, "a cancelled question cannot be answered");
  assert.equal(t.answered().length, 1);
});

test("run.stop for the run (stopRun) cancels the question the same way", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  await t.send("出报告", { clientId: "c-stopq" });
  await until("the question", () => t.questions().length === 1);

  assert.equal(await t.handler.stopRun(t.taskId()), true);
  await until("the run to finish", () => t.finished());
  assert.equal(decisions[0]?.permissionDecision, "deny");
  assert.equal(decisions[0]?.permissionDecisionReason, "The user stopped the run");
  assert.deepEqual(t.answered().map((a) => [a.cancelled, a.answers]), [[true, {}]]);
  assert.equal(t.statusOf(t.taskId()), "stopped");
});

test("an aborted signal on the held call cancels the question", async () => {
  const abort = new AbortController();
  const decisions: (Decision | undefined)[] = [];
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      const decision = await askTool(turn, FORMAT_ASK, { signal: abort.signal });
      decisions.push(decision);
      return INTERRUPTED;
    },
  });
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);
  abort.abort();
  await until("the call to be denied", () => decisions.length === 1);
  assert.equal(decisions[0]?.permissionDecision, "deny");
  assert.equal(decisions[0]?.permissionDecisionReason, "The user stopped the run");
  assert.deepEqual(t.answered().map((a) => [a.cancelled, a.answers]), [[true, {}]]);
  assert.equal(await t.handler.answerQuestion(idOfOpenQuestion(t), { [FORMAT_Q]: "x" }), false);
  await until("the run to finish", () => t.finished());
});

test("a signal that is already aborted records nothing", async () => {
  const abort = new AbortController();
  abort.abort();
  const decisions: (Decision | undefined)[] = [];
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      decisions.push(await askTool(turn, FORMAT_ASK, { signal: abort.signal }));
      return "完";
    },
  });
  await t.send("出报告");
  await until("the run to finish", () => t.finished());
  assert.equal(decisions[0]?.permissionDecision, "deny");
  assert.deepEqual([t.questions(), t.answered()], [[], []]);
  assert.deepEqual(t.app.texts, ["完"]);
});

test("shutdown cancels an open question", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(FORMAT_ASK, decisions) });
  await t.send("出报告");
  await until("the question", () => t.questions().length === 1);
  const asked = t.questions()[0];

  await t.handler.shutdown();
  assert.deepEqual(t.answered(), [{ id: asked?.id, runId: asked?.runId, answers: {}, cancelled: true }]);
  await until("the call to be denied", () => decisions.length === 1);
  assert.equal(decisions[0]?.permissionDecision, "deny");
  assert.equal(t.statusOf(t.taskId()), "lost");
});

test("a run that ends with a question open cancels it", async () => {
  const t = setup({
    turn: async (_prompt, signal, turn) => {
      void askTool(turn, FORMAT_ASK); // never awaited: the call is still held when the turn ends
      await sleep(30);
      return signal.aborted ? "x" : "完";
    },
  });
  await t.send("出报告");
  await until("the run to finish", () => t.finished());
  assert.deepEqual(t.answered().map((a) => [a.cancelled, a.answers]), [[true, {}]]);
  assert.equal(await t.handler.answerQuestion(idOfOpenQuestion(t), { [FORMAT_Q]: "x" }), false);
});

test("a subagent's call is denied at once with a message to tell the main agent instead, and nothing is asked", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      decisions.push(await askTool(turn, FORMAT_ASK, { agentId: "agent-9" }));
      return "完";
    },
  });
  await t.send("出报告");
  await until("the run to finish", () => t.finished());

  assert.equal(decisions[0]?.permissionDecision, "deny");
  assert.match(decisions[0]?.permissionDecisionReason ?? "", /Tell the main agent what you need to know/);
  assert.match(decisions[0]?.permissionDecisionReason ?? "", /it will ask/);
  assert.deepEqual([t.questions(), t.answered()], [[], []]);
  assert.deepEqual(t.app.texts, ["完"]);
});

test("input that does not fit the tool is denied and asks nothing", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      decisions.push(await askTool(turn, { questions: [] }));
      decisions.push(await askTool(turn, { questions: [FORMAT_ASK.questions[0], FORMAT_ASK.questions[0]] }));
      return "完";
    },
  });
  await t.send("出报告");
  await until("the run to finish", () => t.finished());
  assert.deepEqual(decisions.map((d) => d?.permissionDecision), ["deny", "deny"]);
  assert.deepEqual([t.questions(), t.answered()], [[], []]);
});

test("a plain message answers every open question when the agent asked in parallel", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      const [a, b] = await Promise.all([askTool(turn, FORMAT_ASK, { toolUseId: "toolu_a" }), askTool(turn, VENDORS_ASK, { toolUseId: "toolu_b" })]);
      decisions.push(a, b);
      return "完";
    },
  });
  await t.send("出报告");
  await until("both questions", () => t.questions().length === 2);

  await t.send("2");
  await until("both calls", () => decisions.length === 2);
  assert.deepEqual(decisions[0]?.updatedInput?.answers, { [FORMAT_Q]: "2" });
  assert.deepEqual(decisions[1]?.updatedInput?.answers, { [VENDORS_Q]: "2" });
  assert.equal(t.answered().length, 2);
  await until("the run to finish", () => t.finished());
});

test("a question is open as soon as it is recorded, so the owner's quick reply finds it", async () => {
  const decisions: (Decision | undefined)[] = [];
  const t = setup({ turn: asking(VENDORS_ASK, decisions) });
  const order: string[] = [];
  t.events.subscribe((event) => {
    if (!isLiveEvent(event)) order.push(event.type === "message.created" ? `message:${event.data.direction}` : event.type);
  });
  await t.send("对比供应商");
  await until("the question", () => t.questions().length === 1);
  await t.send("2");
  await until("the run to finish", () => t.finished());
  assert.deepEqual(
    order.filter((o) => o.startsWith("question") || o.startsWith("message")),
    ["message:in", "question.asked", "message:in", "question.answered", "message:out"],
  );
});

// The workspace is committed on every delivery and at the end of every run.

const WORKSPACE = path.join(tmp, "workspace");
/** Git is slower than the fakes: the waits for a commit are longer. */
const GIT_MS = 20_000;
let documentStacks = 0;

/**
 * A real git dir and a document store of their own on the tests' workspace. `documents` is what the handler gets:
 * with `versions`, a repository other than the real one (one that fails or waits).
 */
async function documentStack(versions?: InstanceType<typeof Versions>) {
  const dir = path.join(tmp, `documents-${documentStacks++}`);
  const gitDir = path.join(dir, "versions.git");
  const real = new Versions({ workspace: WORKSPACE, gitDir });
  await real.init();
  const file = path.join(dir, "documents.json");
  const store = new DocumentStore({ file, events: new EventLog(path.join(dir, "events.jsonl")) });
  const git = (...args: string[]) => execFileSync("git", [`--git-dir=${gitDir}`, `--work-tree=${WORKSPACE}`, ...args], { encoding: "utf8" }).trim();
  const documents: Documents = { versions: versions ?? real, store };
  return { versions: real, store, documents, file, git, commitCount: () => Number(git("rev-list", "--count", "HEAD")) };
}

function put(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(WORKSPACE, rel)), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, rel), text);
}

/** A document delivered before the run: its file committed and registered. */
async function seedDocument(d: Awaited<ReturnType<typeof documentStack>>, rel: string, text: string) {
  put(rel, text);
  const commit = await d.versions.commit(`Seed ${rel}`, { paths: [rel], force: [rel] });
  assert.ok(commit);
  return d.store.deliver({ path: rel, version: commit.version, title: "旧稿", kind: "markdown", runId: "k7m2qa" });
}

/** The agent writes a file, as its Write tool does: the file is on disk and the PostToolUse hooks hear of it. `agentId` is a subagent's. */
async function wrote(turn: Turn, rel: string, text: string, agentId?: string): Promise<void> {
  put(rel, text);
  const input = {
    hook_event_name: "PostToolUse",
    tool_name: "Write",
    tool_input: { file_path: rel },
    tool_response: {},
    tool_use_id: "toolu_write",
    ...(agentId ? { agent_id: agentId, agent_type: "collector" } : {}),
  };
  for (const matcher of turn.options.hooks?.PostToolUse ?? []) {
    for (const hook of matcher.hooks) await hook(input as never, "toolu_write", { signal: new AbortController().signal });
  }
}

/** Calls one of Alfred's tools in these options, as the agent would. */
async function callTool(options: Options, name: string, args: Record<string, unknown>): Promise<string> {
  const server = options.mcpServers?.alfred as unknown as {
    instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> };
  };
  const tool = server.instance._registeredTools[name];
  assert.ok(tool, name);
  const result = (await tool.handler(args, {})) as { content: { text: string }[] };
  return result.content.map((c) => c.text).join("\n");
}

/** Waits for the commits the handler still has under way: a shutdown waits for what is in flight. */
const settled = (t: ReturnType<typeof setup>) => t.handler.shutdown();

test("a chat run commits the files it wrote, and only those, with the run in the message; a document among them gets a changed version", async () => {
  const d = await documentStack();
  const doc = await seedDocument(d, "notes/run-doc.md", "# 旧稿\n");
  put("notes/run-unrelated.md", "# 别人写的\n");
  const t = setup({
    documents: d.documents,
    turn: async (_prompt, _signal, turn) => {
      await wrote(turn, "notes/run-doc.md", "# 新稿\n");
      await wrote(turn, "notes/run-new.md", "# 新文件\n");
      return "写好了";
    },
  });
  await t.send("改一下文稿");
  await until("the run to finish", () => t.finished());
  // The document's version is the last thing the end of the run records, after the commit.
  await until("the commit and the version", () => (d.store.versions(doc.id)?.length ?? 0) === 2, GIT_MS);

  const runId = t.taskId();
  assert.equal(d.git("log", "-1", "--format=%s"), `Run ${runId}: 改一下文稿`);
  assert.deepEqual(d.git("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["notes/run-doc.md", "notes/run-new.md"]);
  assert.ok(!d.git("ls-tree", "-r", "--name-only", "HEAD").includes("notes/run-unrelated.md"), "a file the run did not write stays out");
  assert.deepEqual(
    d.store.versions(doc.id)?.map((v) => [v.version, v.reason, v.runId]),
    [[d.git("rev-parse", "HEAD"), "changed", runId], [doc.version, "delivered", "k7m2qa"]],
  );
  assert.equal(d.store.get(doc.id)?.version, d.git("rev-parse", "HEAD"));
  assert.equal(d.store.list().length, 1, "the new file is not a document: nothing delivered it");
});

test("a run that wrote nothing makes no commit", async () => {
  const d = await documentStack();
  const before = d.commitCount();
  const t = setup({ documents: d.documents });
  await t.send("你好");
  await until("the run to finish", () => t.finished());
  await settled(t);
  assert.equal(d.commitCount(), before);
});

test("a run that moves a file to .trash/ commits the removal", async () => {
  const d = await documentStack();
  put("notes/run-trash.md", "# 过期\n");
  assert.ok(await d.versions.commit("Seed", { paths: ["notes/run-trash.md"] }));
  const t = setup({
    documents: d.documents,
    turn: async (_prompt, _signal, turn) => {
      const moved = await callTool(turn.options, "move_file", { from: "notes/run-trash.md", to: ".trash/run-trash.md" });
      assert.match(moved, /Moved/);
      return "删了";
    },
  });
  await t.send("把过期的删掉");
  await until("the run to finish", () => t.finished());
  await until("the commit", () => d.git("log", "-1", "--format=%s").startsWith("Run "), GIT_MS);

  assert.equal(d.git("log", "-1", "--format=%s"), `Run ${t.taskId()}: 把过期的删掉`);
  assert.equal(d.git("show", "--name-only", "--format=", "HEAD"), "notes/run-trash.md");
  assert.ok(!fs.existsSync(path.join(WORKSPACE, "notes/run-trash.md")));
  assert.ok(!d.git("ls-tree", "-r", "--name-only", "HEAD").includes("notes/run-trash.md"));
  assert.deepEqual(readRunFile(t.taskId())?.files, [], "the run's card lists nothing it moved into .trash/");
});

test("a start purges a trashed file the sweep has held for 31 days, with its document and annotations", async () => {
  const d = await documentStack();
  const doc = await seedDocument(d, "notes/old-trash.md", "# 过期\n");
  d.store.submit({ documentId: doc.id, version: doc.version, annotations: [{ target: { kind: "document" }, comment: "改" }], runId: "s2d8kp" });
  fs.mkdirSync(path.join(WORKSPACE, ".trash"), { recursive: true });
  fs.renameSync(path.join(WORKSPACE, "notes/old-trash.md"), path.join(WORKSPACE, ".trash/old-trash.md"));
  d.store.move("notes/old-trash.md", ".trash/old-trash.md");
  fs.mkdirSync(path.dirname(TRASH_STATE_FILE), { recursive: true });
  fs.writeFileSync(TRASH_STATE_FILE, JSON.stringify({ "old-trash.md": new Date(Date.now() - 31 * 86_400_000).toISOString() }));

  setup({ documents: d.documents });

  assert.equal(fs.existsSync(path.join(WORKSPACE, ".trash/old-trash.md")), false);
  const held = readDocumentFile(d.file);
  assert.deepEqual(held.documents, [], "the document entry is gone");
  assert.deepEqual(held.annotations, [], "and so are its annotations");
});

test("without documents a start still purges a trashed file held for 31 days", () => {
  fs.mkdirSync(path.join(WORKSPACE, ".trash"), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, ".trash/no-documents.md"), "# 没有文档\n");
  fs.mkdirSync(path.dirname(TRASH_STATE_FILE), { recursive: true });
  fs.writeFileSync(TRASH_STATE_FILE, JSON.stringify({ "no-documents.md": new Date(Date.now() - 31 * 86_400_000).toISOString() }));

  setup();

  assert.equal(fs.existsSync(path.join(WORKSPACE, ".trash/no-documents.md")), false);
});

test("a delivery in the run is not recorded again at its end, and a change after it is", async () => {
  const d = await documentStack();
  const t = setup({
    documents: d.documents,
    turn: async (_prompt, _signal, turn) => {
      await wrote(turn, "notes/run-kept.md", "# 交付后不改\n");
      assert.match(await callTool(turn.options, "deliver", { path: "notes/run-kept.md" }), /Delivered/);
      await wrote(turn, "notes/run-edited.md", "# 交付后又改\n");
      assert.match(await callTool(turn.options, "deliver", { path: "notes/run-edited.md" }), /Delivered/);
      await wrote(turn, "notes/run-edited.md", "# 交付后又改了\n");
      return "发了两份";
    },
  });
  await t.send("写两份发给我");
  await until("the run to finish", () => t.finished(), GIT_MS);
  const versionsOf = (rel: string) => d.store.versions(d.store.byPath(rel)?.id ?? "")?.length ?? 0;
  await until("the end of the run to be recorded", () => versionsOf("notes/run-edited.md") === 2, GIT_MS);

  const runId = t.taskId();
  const kept = d.store.byPath("notes/run-kept.md");
  const edited = d.store.byPath("notes/run-edited.md");
  assert.ok(kept && edited);
  assert.deepEqual(d.store.versions(kept.id)?.map((v) => [v.reason, v.runId]), [["delivered", runId]], "no second version for a file that did not change");
  assert.deepEqual(d.store.versions(edited.id)?.map((v) => [v.reason, v.runId]), [["changed", runId], ["delivered", runId]]);
  assert.equal(d.git("log", "-1", "--format=%s"), `Run ${runId}: 写两份发给我`);
  assert.equal(d.git("show", "--name-only", "--format=", "HEAD"), "notes/run-edited.md");

  const delivered = t.messages().flatMap((m) => m.files);
  assert.deepEqual(
    delivered.map((f) => [f.path, f.documentId, f.version]),
    [
      ["notes/run-kept.md", kept.id, kept.version],
      ["notes/run-edited.md", edited.id, d.store.versions(edited.id)?.[1]?.version],
    ],
    "the messages name the version each delivery made",
  );
});

test("a background subagent commits its own files when it ends, and the run that started it commits none of them", async () => {
  const d = await documentStack();
  const t = setup({
    documents: d.documents,
    turn: async (_prompt, _signal, turn) => {
      const background = await startBackground(turn, 1);
      // The step comes after task_started in the stream, so the subagent is live once it has been handled.
      turn.emit(toolCalls([{ name: "WebFetch", input: { url: "https://example.com/a" } }], background.toolUseId));
      await until("the subagent to start", () => t.live.some((e) => e.type === "run.step"));
      await wrote(turn, "notes/run-background.md", "# 后台写的\n", background.agentId);
      turn.emit(taskNotification(background.agentId));
      return "派出去了";
    },
  });
  const before = d.commitCount();
  await t.send("派一个后台任务");
  await until("the run to finish", () => t.finished());
  await until("the subagent's run to finish", () => t.subagentIds().length === 1 && t.subagentIds().every((id) => t.statusOf(id) === "done"));
  await until("the commit", () => d.commitCount() > before, GIT_MS);
  await settled(t);

  const [subId] = t.subagentIds();
  assert.equal(d.commitCount(), before + 1, "one commit: the parent run wrote nothing itself");
  assert.equal(d.git("log", "-1", "--format=%s"), `Run ${subId}: 读第 1 页`);
  assert.equal(d.git("show", "--name-only", "--format=", "HEAD"), "notes/run-background.md");
});

test("a stopped run commits what it wrote", async () => {
  const d = await documentStack();
  const hold = held();
  const t = setup({
    documents: d.documents,
    turn: async (prompt, signal, turn) => {
      await wrote(turn, "notes/run-stopped.md", "# 写了一半\n");
      return hold.turn(prompt, signal, turn);
    },
  });
  await t.send("写一份很长的东西");
  await until("the run to start", () => hold.waiting === 1);
  assert.equal(await t.handler.stopRun(t.taskId()), true);
  await until("the interrupted turn to end", () => hold.waiting === 0);
  await until("the run to finish", () => t.finished());
  await until("the commit", () => d.git("log", "-1", "--format=%s").startsWith("Run "), GIT_MS);

  assert.equal(t.statusOf(t.taskId()), "stopped");
  assert.equal(d.git("log", "-1", "--format=%s"), `Run ${t.taskId()}: 写一份很长的东西`);
  assert.equal(d.git("show", "--name-only", "--format=", "HEAD"), "notes/run-stopped.md");
});

test("a commit that fails is logged, and the run still ends done with its reply sent first and never waiting for the commit", async () => {
  const d = await documentStack();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let commits = 0;
  const failing = {
    commit: async () => {
      commits++;
      await gate;
      throw new Error("index.lock exists");
    },
  } as unknown as InstanceType<typeof Versions>;
  const t = setup({
    documents: { versions: failing, store: d.store },
    turn: async (_prompt, _signal, turn) => {
      await wrote(turn, "notes/run-failing.md", "# 提交不了\n");
      return "写好了";
    },
  });
  await t.send("写一份");
  await until("the commit to start", () => commits === 1);

  assert.ok((t.app.texts[0] ?? "").startsWith("写好了"), "the reply went out while the commit is still waiting");
  assert.equal(t.statusOf(t.taskId()), "done", "so did the run's end");
  release();
  await settled(t);
  assert.equal(t.statusOf(t.taskId()), "done");
  assert.equal(readRunFile(t.taskId())?.error, undefined);
  assert.deepEqual(t.messages().filter((m) => m.direction === "out" && /出错/.test(m.text)), [], "nothing about the failure reaches the owner");
});

test("without documents a run commits nothing, and still runs", async () => {
  const d = await documentStack();
  const before = d.commitCount();
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      await wrote(turn, "notes/run-undocumented.md", "# 没有版本库\n");
      return "好";
    },
  });
  await t.send("写一份");
  await until("the run to finish", () => t.finished());
  await settled(t);
  assert.equal(t.statusOf(t.taskId()), "done");
  assert.equal(d.commitCount(), before);
});

test("a stopped run keeps an estimate of the responses no result reported, marked as estimated, and the day's spend counts it", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  const stall = streamThenStall([...response("r1", SONNET, FIRST, 50), ...response("r2", SONNET, SECOND, 20, 2)]);
  const t = setup({ turn: (prompt, signal, live) => (prompt === "第一句" ? Promise.resolve(priced("好")) : stall.turn(prompt, signal, live)), interruptMs: 20, stateFile });
  await t.send("第一句");
  await until("the first run to finish", () => t.finished());
  await t.send("第二句");
  await stall.taken;
  await t.send("/stop");
  const runId = t.taskId();
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  const run = readRunFile(runId);
  assert.ok(Math.abs((run?.costUsd ?? 0) - (0.0008 + 0.02136)) < 1e-9, `the estimate of both responses, got ${run?.costUsd}`);
  assert.equal(run?.costEstimated, true);
  assert.deepEqual(Object.keys(run?.modelCostUsd ?? {}), [SONNET]);
  const owner = JSON.parse(fs.readFileSync(stateFile, "utf8")).owner;
  assert.ok(Math.abs(owner.spendDayUsd - (0.001 + 0.0008 + 0.02136)) < 1e-9, "the day's spend counts it");
  assert.ok(Math.abs(owner.totalCostUsd - (0.001 + 0.0008 + 0.02136)) < 1e-9, "and the owner's total");
});

test("a run whose last turn has a result records the result's cost, with no estimate on top of the responses it reported", async () => {
  const t = setup({
    turn: async (_prompt, _signal, live) => {
      for (const message of response("r1", SONNET, FIRST, 50)) live.emit(message);
      return priced("好", 0.5);
    },
  });
  await t.send("一句");
  await until("the run to finish", () => t.finished());
  const run = readRunFile(t.taskId());
  assert.equal(run?.costUsd, 0.5);
  assert.notEqual(run?.costEstimated, true);
});

test("a run with an earlier result and an aborted turn after it records the result, plus the estimate of that turn only", async () => {
  let finishFirst!: () => void;
  const firstEnds = new Promise<void>((resolve) => (finishFirst = resolve));
  const stall = streamThenStall(response("r2", SONNET, SECOND, 20, 2));
  const t = setup({
    interruptMs: 20,
    turn: async (prompt, signal, live) => {
      if (prompt !== "第一句") return stall.turn(prompt, signal, live);
      // A large response: were the result not to settle it, its estimate would show.
      for (const message of response("r1", SONNET, { input_tokens: 100_000, output_tokens: 1 }, 1000)) live.emit(message);
      await firstEnds;
      return priced("好", 0.3);
    },
  });
  await t.send("第一句");
  await until("the first turn to start", () => t.agent.prompts.length === 1);
  await t.send("第二句");
  await until("the follow-up to be taken into the run", () => t.messages().some((m) => m.text === "第二句" && m.runId !== undefined));
  finishFirst();
  await stall.taken;
  await t.send("/stop");
  const runId = t.taskId();
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  const run = readRunFile(runId);
  assert.ok(Math.abs((run?.costUsd ?? 0) - (0.3 + 0.02136)) < 1e-9, `the result, then the estimate of the turn after it, got ${run?.costUsd}`);
  assert.equal(run?.costEstimated, true);
});

test("a model with no remembered unit price adds nothing to an aborted run, which is not marked estimated", async () => {
  const stall = streamThenStall(response("h1", "claude-haiku-5-5", { input_tokens: 500, output_tokens: 1 }, 100));
  const t = setup({ turn: (prompt, signal, live) => (prompt === "第一句" ? Promise.resolve(priced("好")) : stall.turn(prompt, signal, live)), interruptMs: 20 });
  await t.send("第一句");
  await until("the first run to finish", () => t.finished());
  await t.send("第二句");
  await stall.taken;
  await t.send("/stop");
  const runId = t.taskId();
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  assert.equal(readRunFile(runId)?.costUsd, 0);
  assert.notEqual(readRunFile(runId)?.costEstimated, true);
});

test("the unit prices a result sets are kept in the state file, so a restarted handler estimates an aborted run from them", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  const first = setup({ turn: async () => priced("好"), stateFile });
  await first.send("第一句");
  await until("the first run to finish", () => first.finished());
  await first.handler.shutdown();
  const remembered = JSON.parse(fs.readFileSync(stateFile, "utf8")).owner.unitPrices;
  assert.ok(Math.abs(remembered[SONNET] - 1e-6) < 1e-12, "the price is on disk");

  const stall = streamThenStall(response("r1", SONNET, FIRST, 50));
  const second = setup({ turn: stall.turn, interruptMs: 20, stateFile });
  await second.send("第二句");
  await stall.taken;
  await second.send("/stop");
  const runId = second.taskId();
  await until("the run to stop", () => second.statusOf(runId) === "stopped");
  assert.ok(Math.abs((readRunFile(runId)?.costUsd ?? 0) - 0.0008) < 1e-9);
  assert.equal(readRunFile(runId)?.costEstimated, true);
});

test("a reply with two separators is three messages of the run in order, and an app reply of a run that wrote a file has no footer", async () => {
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      await wrote(turn, "notes/split-reply.md", "# 记录\n");
      return "一\n<!-- split -->\n二\n  <!-- split -->  \n三";
    },
  });
  await t.send("分三条说");
  await until("the run to finish", () => t.finished());

  const out = t.messages().filter((m) => m.direction === "out");
  assert.deepEqual(out.map((m) => m.text), ["一", "二", "三"]);
  assert.ok(out.every((m) => !/工作台：|（运行 /.test(m.text)), "no workbench link and no run id on an app reply");
  assert.ok(out.every((m) => m.runId === t.taskId()));
  assert.deepEqual(t.app.texts, out.map((m) => m.text));
});

test("an error reply that contains the separator is sent as one message", async () => {
  const t = setup({ turn: async () => ({ is_error: true, result: "坏了\n<!-- split -->\n真的坏了", total_cost_usd: 0, modelUsage: {} }) });
  await t.send("试试");
  await until("the run to finish", () => t.finished());

  assert.deepEqual(t.messages().filter((m) => m.direction === "out").map((m) => m.text), ["出错了：坏了\n<!-- split -->\n真的坏了"]);
});

test("a background subagent is not admitted once the monthly cap is reached, though its run started under it", async (ctx) => {
  // The day's cap is out of the way, so it is the month's that denies.
  process.env.ALFRED_DAILY_BUDGET_USD = "1000";
  ctx.after(() => void delete process.env.ALFRED_DAILY_BUDGET_USD);
  let denied = "";
  let turns = 0;
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      if (++turns === 1) return priced("第一轮", 250); // over the default monthly cap of 200
      const input = {
        hook_event_name: "PreToolUse",
        tool_name: "Agent",
        tool_use_id: "toolu_late",
        tool_input: { subagent_type: "collector", description: "晚了", prompt: "brief", run_in_background: true },
      };
      for (const matcher of turn.options.hooks?.PreToolUse ?? []) {
        for (const hook of matcher.hooks) denied += JSON.stringify(await hook(input as never, "toolu_late", { signal: new AbortController().signal }));
      }
      return "第二轮";
    },
  });
  await t.send("first");
  await t.send("second");
  await until("both turns", () => turns === 2 && t.finished());
  assert.match(denied, /spend cap/);
  assert.match(denied, /deny/);
});

// Bots: a message sent to a bot starts a run of that bot, in a chat of its own.

const TAX = {
  id: "tax",
  name: "报税助手",
  description: "Helps the owner with tax filing",
  instructions: "Answer only about tax. Keep working notes in your notes folder.",
  model: "haiku",
  runBudgetUsd: 0.5,
  tools: ["WebSearch", "bogus", "mcp__nothing"],
} as const;

let botFiles = 0;

/** A handler that serves the bot `tax` beside Alfred. */
function botSetup(options: { turn?: TurnFn; interruptMs?: number; stateFile?: string; bot?: Partial<Omit<typeof TAX, "tools">> & { tools?: string[] }; friction?: InstanceType<typeof FrictionStore> } = {}) {
  const n = botFiles++;
  const bots = new BotStore({ file: path.join(tmp, `bots-${n}`, "bots.json"), events: new EventLog(path.join(tmp, `bots-${n}`, "events.jsonl")) });
  const bot = bots.create({ ...TAX, tools: [...TAX.tools], ...options.bot });
  const t = setup({ turn: options.turn, interruptMs: options.interruptMs, stateFile: options.stateFile, bots, friction: options.friction });
  return { ...t, bots, bot, sendBot: (text: string, more: Partial<Inbound> = {}) => t.send(text, { botId: bot.id, ...more }) };
}

/** Runs every PreToolUse hook of the options on one call, as the SDK does, and gives the reason of the deny, if any. */
async function denial(turn: Turn, toolName: string, input: Record<string, unknown>): Promise<string | undefined> {
  const event = { hook_event_name: "PreToolUse", session_id: SESSION, transcript_path: "/dev/null", cwd: "/", tool_name: toolName, tool_input: input, tool_use_id: "toolu_w" };
  const hooks = (turn.options.hooks?.PreToolUse ?? []).flatMap((matcher) => matcher.hooks);
  const outputs = await Promise.all(hooks.map((hook) => hook(event as never, "toolu_w", { signal: new AbortController().signal })));
  for (const out of outputs) {
    const specific = "hookSpecificOutput" in out ? (out.hookSpecificOutput as Decision | undefined) : undefined;
    if (specific?.permissionDecision === "deny") return specific.permissionDecisionReason;
  }
  return undefined;
}

test("invariant 1 through the full handler: a bot's friction_add cannot find a sentence the owner wrote only to Alfred, and the refusal equals an invented sentence's, word for word", async () => {
  const ALFRED_SENTENCE = "只在 Alfred 的聊天里说过这句话。";
  let botOptions: Options | undefined;
  const t = botSetup({
    friction: new FrictionStore({ file: path.join(fs.mkdtempSync(path.join(tmp, "friction-invariant1-")), "friction.json") }),
    turn: async (_prompt, _signal, turn) => {
      if (turn.options.maxBudgetUsd === 0.5) botOptions = turn.options; // the bot's run
      return "好";
    },
  });
  await t.send(ALFRED_SENTENCE);
  await until("Alfred's run", () => t.finished(1));
  await t.sendBot("记一下");
  await until("the bot's run", () => t.finished(2));
  assert.ok(botOptions, "the bot's turn ran");

  const onAlfred = await callTool(botOptions, "friction_add", { what: "x", quote: ALFRED_SENTENCE, signal: "other" });
  const invented = await callTool(botOptions, "friction_add", { what: "x", quote: "一句谁都没说过的话", signal: "other" });
  assert.equal(onAlfred, invented);
  assert.match(invented, /quote is not in one of the owner's messages/);
});

test("a bot's friction_add tells the owner in the bot's own chat, with the id of the run that made the call, never in Alfred's", async () => {
  const COMPLAINT = "这个报税流程太慢了。";
  let botOptions: Options | undefined;
  const t = botSetup({
    friction: new FrictionStore({ file: path.join(fs.mkdtempSync(path.join(tmp, "friction-notice-")), "friction.json") }),
    turn: async (_prompt, _signal, turn) => {
      if (turn.options.maxBudgetUsd === 0.5) botOptions = turn.options; // the bot's run
      return "好";
    },
  });
  await t.sendBot(COMPLAINT);
  await until("the bot's run", () => t.finished(1));
  assert.ok(botOptions, "the bot's turn ran");

  const result = await callTool(botOptions, "friction_add", { what: "报税流程太慢", quote: COMPLAINT, signal: "complained" });
  assert.match(result, /the owner was told/);
  const isNotice = (m: Message) => m.direction === "out" && m.text.includes("说错了就告诉我");
  await until("the notice", () => t.messages().some(isNotice));
  const notice = t.messages().find(isNotice);
  assert.equal(notice?.botId, "tax", "the notice is in the bot's chat");
  assert.equal(notice?.runId, t.taskId(), "the notice carries the run's id, so a spoken run reads it among its replies");
});

test("a bot's chat and Alfred's keep separate sessions under bot:<id> and owner, and every run's spend counts on the owner", async () => {
  const t = botSetup({ turn: async () => priced("好", 0.01) });
  await t.sendBot("报税的事");
  await until("the bot's run", () => t.finished(1));
  let state = t.state();
  assert.deepEqual(Object.keys(state).sort(), ["bot:tax", "owner"]);
  assert.equal(state["bot:tax"]?.sessionId, SESSION);
  assert.ok(Math.abs(Number(state["bot:tax"]?.sessionCostUsd) - 0.01) < 1e-9, "the session cost is the bot's");
  assert.equal(state.owner?.sessionId, undefined, "the bot's run is not Alfred's session");
  assert.equal(state.owner?.sessionCostUsd, 0);
  assert.ok(Math.abs(Number(state.owner?.spendDayUsd) - 0.01) < 1e-9, "the day's spend is the owner's");
  assert.ok(Math.abs(Number(state.owner?.spendMonthUsd) - 0.01) < 1e-9);

  await t.send("Alfred，你好");
  await until("Alfred's run", () => t.finished(2));
  state = t.state();
  assert.equal(state.owner?.sessionId, SESSION);
  assert.ok(Math.abs(Number(state.owner?.sessionCostUsd) - 0.01) < 1e-9, "Alfred's session cost does not hold the bot's");
  assert.ok(Math.abs(Number(state["bot:tax"]?.sessionCostUsd) - 0.01) < 1e-9, "nor the other way round");
  assert.ok(Math.abs(Number(state.owner?.spendDayUsd) - 0.02) < 1e-9, "both runs count toward the day");
  assert.ok(Math.abs(Number(state.owner?.totalCostUsd) - 0.02) < 1e-9);

  // /new acts on the chat it is sent in.
  await t.sendBot("/new");
  state = t.state();
  assert.equal(state["bot:tax"]?.sessionId, undefined);
  assert.equal((state["bot:tax"]?.previousSession as { sessionId?: string } | undefined)?.sessionId, SESSION);
  assert.equal(state.owner?.sessionId, SESSION, "Alfred's session stays");
  assert.equal(state.owner?.previousSession, undefined);
});

test("a bot's run reads the daily cap from the owner's record", async (ctx) => {
  process.env.ALFRED_DAILY_BUDGET_USD = "0.005";
  ctx.after(() => void delete process.env.ALFRED_DAILY_BUDGET_USD);
  const t = botSetup({ turn: async () => priced("好", 0.01) });
  await t.sendBot("第一条");
  await until("the first run", () => t.finished(1));
  await t.sendBot("第二条");
  await until("the refusal", () => /每日上限/.test(t.app.texts.at(-1) ?? ""));
  assert.equal(new Set(t.runs().filter((r) => r.kind === "task").map((r) => r.id)).size, 1, "no second run starts");
  const refusal = t.messages().findLast((m) => m.direction === "out");
  assert.equal(refusal?.botId, "tax");
});

test("/model in a bot's chat changes nothing and says in one line that the bot's record sets it", async () => {
  const t = botSetup();
  await t.send("hi");
  await until("Alfred's run", () => t.finished(1));
  const before = JSON.stringify(t.state());
  for (const text of ["/model opus", "/model"]) {
    const texts = t.app.texts.length;
    await t.sendBot(text);
    assert.equal(t.app.texts.length, texts + 1);
    const line = t.app.texts.at(-1) ?? "";
    assert.ok(!line.includes("\n"), "one line");
    assert.match(line, /报税助手 的模型由它自己的设置决定（现在是 haiku）/);
  }
  assert.equal(JSON.stringify(t.state()), before, "no state changed");
  assert.equal(t.bots.get("tax")?.model, "haiku");
  await t.send("/model opus");
  assert.equal(t.state().owner?.model, "opus", "Alfred's /model still switches Alfred's model");
});

test("/status in a bot's chat shows the bot's model and session and the owner's caps", async () => {
  const t = botSetup({ turn: async () => priced("好", 0.01) });
  await t.sendBot("你好");
  await until("the run", () => t.finished(1));
  await t.sendBot("/status");
  const status = t.app.texts.at(-1) ?? "";
  assert.match(status, /模型：haiku/);
  assert.match(status, /会话：sess-1.*本会话花费 \$0\.010/);
  assert.match(status, /今天 \$0\.010 \/ 上限/);
});

test("run.stop reaches a bot's live run, and what it says carries the bot's id", async () => {
  const gate = held();
  const t = botSetup({ turn: gate.turn });
  await t.sendBot("慢慢做");
  await until("the bot's run", () => gate.waiting === 1);
  const runId = t.taskId();
  assert.equal(t.runs().find((r) => r.id === runId)?.botId, "tax");
  assert.equal(await t.handler.stopRun("zzzzzz"), false);
  assert.equal(await t.handler.stopRun(runId), true);
  await until("the run to stop", () => t.statusOf(runId) === "stopped");
  const said = t.messages().findLast((m) => m.direction === "out");
  assert.equal(said?.text, "已停止当前运行。");
  assert.equal(said?.botId, "tax");
});

test("/stop in a bot's chat stops that chat's run and leaves Alfred's alone", async () => {
  const gate = held();
  const t = botSetup({ turn: gate.turn });
  await t.send("Alfred 的活");
  await t.sendBot("bot 的活");
  await until("both runs", () => gate.waiting === 2);
  const runIds = t.runs().filter((r) => r.kind === "task").map((r) => [r.id, r.botId] as const);
  const botRun = runIds.find(([, botId]) => botId === "tax")?.[0] ?? "";
  const alfredRun = runIds.find(([, botId]) => botId === undefined)?.[0] ?? "";
  await t.sendBot(`/stop ${alfredRun}`);
  assert.equal(t.statusOf(alfredRun), "running", "a bot's chat names only its own runs");
  assert.match(t.app.texts.at(-1) ?? "", /没有进行中或排队的运行/);
  await t.sendBot("/stop");
  await until("the bot's run to stop", () => t.statusOf(botRun) === "stopped");
  assert.equal(t.statusOf(alfredRun), "running", "Alfred's run goes on");
});

test("a bot's run is built from its record: model, budget, tools, prompt and home; Alfred's keeps its own", async () => {
  const seen: Options[] = [];
  const t = botSetup({ turn: async (_prompt, _signal, turn) => (seen.push(turn.options), "好") });
  await t.sendBot("你好");
  await until("the bot's run", () => t.finished(1));
  await t.send("你好");
  await until("Alfred's run", () => t.finished(2));
  const [bot, alfred] = seen;
  assert.ok(bot && alfred);
  const { MODELS } = await import("./config.ts");
  assert.equal(bot.model, MODELS.haiku);
  assert.equal(bot.maxBudgetUsd, 0.5);
  assert.notEqual(alfred.maxBudgetUsd, 0.5);
  assert.deepEqual(bot.tools, ["Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "Skill", "AskUserQuestion"]);
  assert.ok(!bot.allowedTools?.includes("mcp__alfred__spend_query"));
  assert.ok(!bot.allowedTools?.some((name) => name.startsWith("mcp__alfred__task_")));
  assert.ok(alfred.allowedTools?.includes("mcp__alfred__spend_query"));
  const prompt = String(bot.systemPrompt);
  assert.match(prompt, /^You are 报税助手, one of the owner's assistants in the Alfred app\./);
  assert.match(prompt, /Answer only about tax\./);
  assert.match(prompt, /bots\/tax\//);
  assert.match(String(alfred.systemPrompt), /^You are Alfred, a personal research assistant/);
  for (const dir of ["inbox", "reports", "notes"]) assert.ok(fs.statSync(path.join(tmp, "workspace", "bots", "tax", dir)).isDirectory(), `bots/tax/${dir}`);
});

test("the guard of a bot's chat denies a write outside its home, memory/ and .trash/, and Alfred's denies one under bots/", async () => {
  const verdicts: Record<string, string | undefined> = {};
  const t = botSetup({
    turn: async (_prompt, _signal, turn) => {
      const bot = turn.options.maxBudgetUsd === 0.5;
      const who = bot ? "bot" : "alfred";
      verdicts[`${who} notes`] = await denial(turn, "Write", { file_path: "notes/x.md" });
      verdicts[`${who} home`] = await denial(turn, "Write", { file_path: "bots/tax/notes/x.md" });
      verdicts[`${who} memory`] = await denial(turn, "Write", { file_path: "memory/x.md" });
      return "好";
    },
  });
  await t.sendBot("写点东西");
  await until("the bot's run", () => t.finished(1));
  await t.send("写点东西");
  await until("Alfred's run", () => t.finished(2));
  assert.match(verdicts["bot notes"] ?? "", /only bots\/tax\/, memory\/, \.trash\//);
  assert.equal(verdicts["bot home"], undefined);
  assert.equal(verdicts["bot memory"], undefined);
  assert.equal(verdicts["alfred notes"], undefined);
  assert.match(verdicts["alfred home"] ?? "", /bots\/ may be read but not changed/);
  assert.equal(verdicts["alfred memory"], undefined);
});

/** A turn that streams a text block, asks one question and ends when it is answered. */
const streamingAsker: TurnFn = async (_prompt, _signal, turn) => {
  turn.emit(messageStart("msg_a"));
  turn.emit(blockStart(0, "text"));
  turn.emit(textDelta(0, "稍等"));
  await askTool(turn, FORMAT_ASK);
  return "好了";
};

test("every event of a bot's chat carries its botId: messages in and out, run.updated, message.delta, question.asked and question.answered; the run record too", async () => {
  const t = botSetup({ turn: streamingAsker });
  await t.sendBot("出一份报告", { clientId: "c-bot" });
  await until("the question", () => t.questions().length === 1);
  assert.equal(t.questions()[0]?.botId, "tax");
  // answerQuestion finds the question in any chat.
  assert.equal(await t.handler.answerQuestion(idOfOpenQuestion(t), { [FORMAT_Q]: "长文章" }), true);
  await until("the run", () => t.finished(1));
  assert.equal(t.answered()[0]?.botId, "tax");
  assert.deepEqual(t.messages().map((m) => [m.direction, m.botId]), [["in", "tax"], ["out", "tax"]]);
  const runs = t.runs();
  assert.ok(runs.length >= 2 && runs.every((r) => r.botId === "tax"), "every run.updated");
  const deltas = t.live.filter((e) => e.type === "message.delta");
  assert.ok(deltas.length > 0 && deltas.every((e) => e.type === "message.delta" && e.data.botId === "tax"));
  assert.equal(readRunFile(t.taskId())?.botId, "tax", "the run record");
});

test("Alfred's chat carries no botId on any event or record, with bots wired in", async () => {
  const t = botSetup({ turn: streamingAsker });
  await t.send("出一份报告", { clientId: "c-alfred" });
  await until("the question", () => t.questions().length === 1);
  assert.equal(await t.handler.answerQuestion(idOfOpenQuestion(t), { [FORMAT_Q]: "长文章" }), true);
  await until("the run", () => t.finished(1));
  const all = t.events.readSince(0).map((e) => e.data as object);
  assert.ok(all.length >= 5);
  assert.ok(all.every((data) => !Object.hasOwn(data, "botId")), "no event data has the key");
  assert.ok(t.live.every((e) => !Object.hasOwn(e.data, "botId")));
  assert.equal(Object.hasOwn(readRunFile(t.taskId()) ?? {}, "botId"), false);
});

test("the task deliveries and the lost-run note wait for Alfred's next message: a bot's chat does not take them", async () => {
  // A restart that cut a run short leaves a note for the owner's next message to Alfred.
  const delivery = { taskId: "t1", title: "晨报", runId: "k7m2qa", at: "2026-11-28T08:00:00.000Z", summary: "出了", files: [] };
  const stateFile = path.join(tmp, "state-seeded", "agent-state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ owner: { model: "sonnet", sessionCostUsd: 0, totalCostUsd: 0, taskDeliveries: [delivery], lostRuns: [{ id: "m8d2qw", title: "旧运行" }] } }));
  const bots = new BotStore({ file: path.join(tmp, "bots-seeded", "bots.json"), events: new EventLog(path.join(tmp, "bots-seeded", "events.jsonl")) });
  bots.create({ ...TAX, tools: [] });
  const seeded = setup({ turn: async (prompt) => `echo: ${prompt}`, stateFile, bots });
  await seeded.send("看看", { botId: "tax" });
  await until("the bot's run", () => seeded.finished(1));
  assert.ok(!seeded.agent.prompts[0]?.includes("晨报"), "the bot's prompt has no delivery");
  assert.ok(!seeded.app.texts.some((text) => text.includes("旧运行")), "no lost-run note in the bot's chat");
  assert.equal((seeded.state().owner?.taskDeliveries as unknown[] | undefined)?.length, 1, "kept for Alfred");
  await seeded.send("早");
  await until("Alfred's run", () => seeded.finished(2));
  assert.ok(seeded.agent.prompts[1]?.includes("晨报"));
  assert.ok(seeded.app.texts.some((text) => text.includes("旧运行")));
});

// Tokens: a run records the tokens of its own results, by model, beside its cost.

const HAIKU = "claude-haiku-5-5";
interface Totals {
  input: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** A result carrying the session's running total for sonnet, as the SDK's does: these tokens, at this cost. */
function running(text: string, t: Totals, costUsd: number): Priced {
  return {
    result: text,
    total_cost_usd: costUsd,
    modelUsage: {
      [SONNET]: {
        inputTokens: t.input,
        outputTokens: t.output ?? 0,
        cacheReadInputTokens: t.cacheRead ?? 0,
        cacheCreationInputTokens: t.cacheWrite ?? 0,
        webSearchRequests: 0,
        costUSD: costUsd,
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      },
    },
  };
}

const tokensOf = (input: number, output = 0, cacheRead = 0, cacheWrite = 0) => ({ [SONNET]: { input, output, cacheRead, cacheWrite, webSearches: 0 } });

/** A run of two turns, the second a follow-up taken into the run: it ends with two results, the second the running total of the first plus its own. */
async function twoResultRun(stateFile: string, totals: [Priced, Priced]) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let n = 0;
  const t = setup({
    stateFile,
    turn: async () => {
      if (n === 0) await gate;
      return totals[n++] ?? assert.fail("a third turn");
    },
  });
  await t.send("第一句");
  await until("the first turn to start", () => t.agent.prompts.length === 1);
  await t.send("第二句");
  await until("the follow-up to be taken into the run", () => t.messages().some((m) => m.text === "第二句" && m.runId !== undefined));
  release();
  await until("the run to finish", () => t.finished());
  return t;
}

function stateAt(stateFile: string): Record<string, unknown> {
  return (JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, Record<string, unknown>>).owner ?? {};
}

test("each run records only its own tokens: two results in one run, and two runs of one resumed session with the state read back from disk between them", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  const first = await twoResultRun(stateFile, [running("好", { input: 1000, output: 100 }, 0.002), running("好", { input: 1500, output: 150, cacheRead: 400, cacheWrite: 20 }, 0.003)]);
  const firstRun = readRunFile(first.taskId());
  assert.deepEqual(firstRun?.modelTokens, tokensOf(1500, 150, 400, 20), "the run's two results are the session's running total, which started at zero");
  assert.equal(firstRun?.costUsd, 0.003);
  assert.deepEqual(stateAt(stateFile).sessionModelTokens, tokensOf(1500, 150, 400, 20), "the baseline is the last result's total");
  await first.handler.shutdown();

  // A new handler reads the state from disk and resumes the session: its total goes on from the first run's.
  const second = setup({ stateFile, turn: async () => running("好", { input: 1700, output: 180, cacheRead: 400, cacheWrite: 20 }, 0.0034) });
  await second.send("第三句");
  await until("the second run to finish", () => second.finished());
  const secondRun = readRunFile(second.taskId());
  assert.deepEqual(secondRun?.modelTokens, tokensOf(200, 30));
  assert.ok(Math.abs((secondRun?.costUsd ?? 0) - 0.0004) < 1e-9, "the cost as before");
  assert.deepEqual(secondRun?.modelCostUsd && Object.keys(secondRun.modelCostUsd), [SONNET]);
});

test("a session live before tokens were recorded: its first run has no modelTokens, also with a second result, and the next run has exactly its own", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  // The state file of an older version: a cost baseline, no token baseline.
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ owner: { sessionId: SESSION, model: "sonnet", sessionCostUsd: 0.01, sessionModelCostUsd: { [SONNET]: 0.01 }, totalCostUsd: 0.01, lastRunAt: new Date().toISOString() } }),
  );
  const first = await twoResultRun(stateFile, [running("好", { input: 5000, output: 500 }, 0.012), running("好", { input: 5400, output: 560 }, 0.0125)]);
  const firstFile = readRunFile(first.taskId());
  assert.equal("modelTokens" in (firstFile ?? {}), false, "unknown is not zero");
  assert.ok(Math.abs((firstFile?.costUsd ?? 0) - 0.0025) < 1e-9, "the cost is booked as before");
  assert.ok(Math.abs((firstFile?.modelCostUsd?.[SONNET] ?? 0) - 0.0025) < 1e-9);
  assert.deepEqual(stateAt(stateFile).sessionModelTokens, tokensOf(5400, 560), "the baseline is stored for the next run");
  await first.handler.shutdown();

  const second = setup({ stateFile, turn: async () => running("好", { input: 5700, output: 600 }, 0.0129) });
  await second.send("第三句");
  await until("the second run to finish", () => second.finished());
  assert.deepEqual(readRunFile(second.taskId())?.modelTokens, tokensOf(300, 40));
});

test("a running total that started again is all new, also when one token counter is higher than it was", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const before = { input: 100, output: 9000, cacheRead: 0, cacheWrite: 50, webSearches: 0 };
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ owner: { sessionId: SESSION, model: "sonnet", sessionCostUsd: 2, sessionModelCostUsd: { [SONNET]: 2 }, sessionModelTokens: { [SONNET]: before }, totalCostUsd: 2, lastRunAt: new Date().toISOString() } }),
  );
  // The transcript saved no total, so the SDK starts from zero: 0.3 is less than the 2 the baseline holds, and 400 input is more than its 100.
  const t = setup({ stateFile, turn: async () => running("好", { input: 400, output: 300 }, 0.3) });
  await t.send("一句");
  await until("the run to finish", () => t.finished());
  const run = readRunFile(t.taskId());
  assert.deepEqual(run?.modelTokens, tokensOf(400, 300));
  assert.equal(run?.costUsd, 0.3);
});

test("a stopped chat run whose last turn had no result keeps the tokens of its responses, for a model with no remembered price too", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  const stall = streamThenStall([...response("r1", SONNET, FIRST, 50), ...response("h1", HAIKU, { input_tokens: 500, output_tokens: 1 }, 100)]);
  const t = setup({ turn: (prompt, signal, live) => (prompt === "第一句" ? Promise.resolve(priced("好")) : stall.turn(prompt, signal, live)), interruptMs: 20, stateFile });
  await t.send("第一句");
  await until("the first run to finish", () => t.finished());
  await t.send("第二句");
  await stall.taken;
  await t.send("/stop");
  const runId = t.taskId();
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  const run = readRunFile(runId);
  assert.deepEqual(run?.modelTokens, {
    [SONNET]: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 200, webSearches: 0 },
    [HAIKU]: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, webSearches: 0 },
  });
  assert.ok(Math.abs((run?.costUsd ?? 0) - 0.0008) < 1e-9, "only sonnet has a price, so only it adds cost");
  assert.equal(run?.costEstimated, true, "set by the cost, as before");
});

test("a stopped run with a model that has no price and nothing else is not marked estimated, and still has its tokens", async () => {
  const stall = streamThenStall(response("h1", HAIKU, { input_tokens: 500, output_tokens: 1 }, 100));
  const t = setup({ turn: (prompt, signal, live) => (prompt === "第一句" ? Promise.resolve(priced("好")) : stall.turn(prompt, signal, live)), interruptMs: 20 });
  await t.send("第一句");
  await until("the first run to finish", () => t.finished());
  await t.send("第二句");
  await stall.taken;
  await t.send("/stop");
  const runId = t.taskId();
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  const run = readRunFile(runId);
  assert.equal(run?.costUsd, 0);
  assert.notEqual(run?.costEstimated, true);
  assert.deepEqual(run?.modelTokens, { [HAIKU]: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, webSearches: 0 } });
});

test("a run whose first result could not say its tokens takes none from the responses it had no result for either", async () => {
  const stateFile = path.join(tmp, `state-${states++}`, "agent-state.json");
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ owner: { sessionId: SESSION, model: "sonnet", sessionCostUsd: 0.01, sessionModelCostUsd: { [SONNET]: 0.01 }, totalCostUsd: 0.01, lastRunAt: new Date().toISOString() } }),
  );
  const stall = streamThenStall(response("r2", SONNET, SECOND, 20, 2));
  let finishFirst!: () => void;
  const firstEnds = new Promise<void>((resolve) => (finishFirst = resolve));
  const t = setup({
    stateFile,
    interruptMs: 20,
    turn: async (prompt, signal, live) => {
      if (prompt !== "第一句") return stall.turn(prompt, signal, live);
      await firstEnds;
      return running("好", { input: 5000 }, 0.012);
    },
  });
  await t.send("第一句");
  await until("the first turn to start", () => t.agent.prompts.length === 1);
  await t.send("第二句");
  await until("the follow-up to be taken into the run", () => t.messages().some((m) => m.text === "第二句" && m.runId !== undefined));
  finishFirst();
  await stall.taken;
  await t.send("/stop");
  const runId = t.taskId();
  await until("the run to stop", () => t.statusOf(runId) === "stopped");

  const run = readRunFile(runId);
  assert.equal("modelTokens" in (run ?? {}), false);
  assert.equal(run?.costEstimated, true, "the estimate of the cost is as before");
});

test("a background subagent's record holds the tokens of its transcript, and the parent's record holds them too, being inside its result's modelUsage", async () => {
  const { AGENT_CONFIG_DIR } = await import("./config.ts");
  const { subagentTranscript } = await import("./cost.ts");
  const projectDir = path.join(AGENT_CONFIG_DIR, "projects", path.join(tmp, "workspace").replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(projectDir, { recursive: true });
  const t = setup({
    turn: async (_prompt, _signal, turn) => {
      const background = await startBackground(turn, 1);
      const file = subagentTranscript(projectDir, SESSION, background.agentId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const usage = { input_tokens: 500, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      fs.writeFileSync(file, `${JSON.stringify({ type: "assistant", message: { id: "msg_sub", model: SONNET, usage } })}\n`);
      turn.emit(taskNotification(background.agentId));
      // The result's usage counts the main agent's own response (200 in, 50 out) and the subagent's.
      return running("好", { input: 700, output: 90 }, 0.0013);
    },
  });
  await t.send("派活");
  await until("the run to finish", () => t.finished());
  await until("the subagent's run to finish", () => t.subagentIds().every((id) => t.statusOf(id) === "done"));

  const [subId] = t.subagentIds();
  assert.deepEqual(readRunFile(subId ?? "")?.modelTokens, tokensOf(500, 40));
  assert.deepEqual(readRunFile(t.taskId())?.modelTokens, tokensOf(700, 90), "the parent's tokens include the subagent's");
});

test("a bot's chat records its tokens against the bot's own baseline, and Alfred's against Alfred's", async () => {
  const t = botSetup({
    turn: async (prompt) => {
      if (prompt.includes("A1")) return running("好", { input: 1000, output: 100 }, 0.01);
      if (prompt.includes("B1")) return running("好", { input: 300, output: 30 }, 0.003);
      if (prompt.includes("A2")) return running("好", { input: 1300, output: 140 }, 0.013);
      return running("好", { input: 800, output: 80 }, 0.008);
    },
  });
  const runIds: string[] = [];
  const ask = async (text: string, bot: boolean, n: number) => {
    await (bot ? t.sendBot(text) : t.send(text));
    await until(`run ${n}`, () => t.finished(n));
    runIds.push(t.taskId());
  };
  await ask("A1", false, 1);
  await ask("B1", true, 2);
  await ask("A2", false, 3);
  await ask("B2", true, 4);

  assert.deepEqual(runIds.map((id) => readRunFile(id)?.modelTokens), [tokensOf(1000, 100), tokensOf(300, 30), tokensOf(300, 40), tokensOf(500, 50)]);
  const state = t.state();
  assert.deepEqual(state.owner?.sessionModelTokens, tokensOf(1300, 140));
  assert.deepEqual(state["bot:tax"]?.sessionModelTokens, tokensOf(800, 80));
});

// A response that a run cut short booked is not booked again by the next result of the session, whose total holds it.

const { addTokens, weightedTokens } = await import("./cost.ts");

/** Sonnet's price in USD per input-token equivalent, as `running` reports it. */
const PRICE = 1e-6;
const worth = (t: Totals): number => weightedTokens(SONNET, { input: t.input, output: t.output ?? 0, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0 }) * PRICE;
const plus = (...all: Totals[]): Totals => ({
  input: all.reduce((n, t) => n + t.input, 0),
  output: all.reduce((n, t) => n + (t.output ?? 0), 0),
  cacheRead: all.reduce((n, t) => n + (t.cacheRead ?? 0), 0),
  cacheWrite: all.reduce((n, t) => n + (t.cacheWrite ?? 0), 0),
});
/** What the SDK's result reports for a session whose responses add up to `t`. */
const sdkTotal = (t: Totals): Priced => running("好", t, worth(t));
const tokensOfTotals = (t: Totals) => tokensOf(t.input, t.output, t.cacheRead, t.cacheWrite);
/** One response of `t`'s size as the stream sends it, to its end. */
const responseOf = (id: string, t: Totals, model = SONNET): object[] =>
  response(id, model, { input_tokens: t.input, output_tokens: 1, cache_read_input_tokens: t.cacheRead ?? 0, cache_creation_input_tokens: t.cacheWrite ?? 0 }, t.output ?? 0);
/** The same cut short: its start and the output tokens it had reached, no end. */
const cutOf = (id: string, t: Totals, model = SONNET): object[] => responseOf(id, t, model).slice(0, 2);
const near = (actual: unknown, expected: number, what: string) => assert.ok(Math.abs(Number(actual) - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);

/** A handler whose turns are the ones `ends` and `cuts` register for a prompt; every run is a chat run of one session. */
function scripted(options: { stateFile?: string; bot?: boolean } = {}) {
  const script = new Map<string, TurnFn>();
  const turn: TurnFn = (prompt, signal, live) => script.get(prompt)?.(prompt, signal, live) ?? assert.fail(`no turn for ${prompt}`);
  const bot = options.bot ? botSetup({ turn, interruptMs: 20, stateFile: options.stateFile }) : undefined;
  const t = bot ?? setup({ turn, interruptMs: 20, stateFile: options.stateFile });
  const chat = (text: string) => (bot ? bot.sendBot(text) : t.send(text));
  let n = 0;
  return {
    ...t,
    chat,
    /** A run that ends with this result; returns its run id. */
    async ends(prompt: string, result: Priced): Promise<string> {
      script.set(prompt, async () => result);
      await chat(prompt);
      const want = ++n;
      await until(`the run of ${prompt} to finish`, () => t.finished(want));
      return t.taskId();
    },
    /** A run whose stream carries these messages, and that is stopped before any result for them. */
    async cuts(prompt: string, messages: object[]): Promise<string> {
      const stall = streamThenStall(messages);
      script.set(prompt, stall.turn);
      await chat(prompt);
      await stall.taken;
      await chat("/stop");
      const id = t.taskId();
      await until(`the run of ${prompt} to stop`, () => t.statusOf(id) === "stopped");
      n++;
      return id;
    },
  };
}

const sumTokens = (ids: string[], model = SONNET) => {
  const total = new Map();
  for (const id of ids) addTokens(total, readRunFile(id)?.modelTokens ?? {});
  return total.get(model);
};
const sumCost = (ids: string[]) => ids.reduce((n, id) => n + (readRunFile(id)?.costUsd ?? 0), 0);
const newStateFile = () => path.join(tmp, `state-${states++}`, "agent-state.json");
/** The owner's record of a state file as it was before any run: only the prices an earlier result taught it. */
function seedPrices(stateFile: string): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ owner: { model: "sonnet", sessionCostUsd: 0, totalCostUsd: 0, unitPrices: { [SONNET]: PRICE } } }));
}
const booked = (state: Record<string, unknown> | undefined) => state?.sessionBooked as { usd: number; modelUsd: Record<string, number>; modelTokens: Record<string, unknown> } | undefined;

const T1: Totals = { input: 1000, output: 100 };
const A: Totals = { input: 100, output: 50 };
const B: Totals = { input: 10, output: 2 };
const C: Totals = { input: 300, output: 30 };

/** Every response once in what the runs recorded, in the owner's total and in the day's and the month's spend. */
function assertEachOnce(stateFile: string, ids: string[], all: Totals) {
  assert.deepEqual(sumTokens(ids), tokensOfTotals(all)[SONNET], "the tokens of the runs");
  near(sumCost(ids), worth(all), "the cost of the runs");
  const owner = stateAt(stateFile);
  near(owner.totalCostUsd, worth(all), "the owner's total");
  near(owner.spendDayUsd, worth(all), "the day's spend");
  near(owner.spendMonthUsd, worth(all), "the month's spend");
}

test("a run cut in the middle of its only response: the next result books the response once, the estimate's", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile });
  const one = await t.ends("一", sdkTotal(T1));
  const cut = await t.cuts("二", cutOf("b1", B));
  assert.equal(booked(stateAt(stateFile)), undefined, "a cut response is not in the next total, so nothing is kept");
  // The SDK's total does not hold the cut response.
  const three = await t.ends("三", sdkTotal(plus(T1, C)));
  assert.deepEqual(readRunFile(three)?.modelTokens, tokensOf(C.input, C.output));
  assertEachOnce(stateFile, [one, cut, three], plus(T1, B, C));
});

test("a run with one complete response and a cut one: the complete one is booked once, also with the state read back from disk between the runs", async () => {
  const stateFile = newStateFile();
  const first = scripted({ stateFile });
  const one = await first.ends("一", sdkTotal(T1));
  const cut = await first.cuts("二", [...responseOf("a1", A), ...cutOf("b1", B)]);
  const kept = booked(stateAt(stateFile));
  near(kept?.usd, worth(A), "what the estimate booked for the complete response");
  near(kept?.modelUsd[SONNET], worth(A), "by model");
  assert.deepEqual(kept?.modelTokens, tokensOfTotals(A), "and its tokens");
  assert.equal(stateAt(stateFile).sessionCostUsd, worth(T1), "the baseline is the last result's, not raised");
  await first.handler.shutdown();

  const second = scripted({ stateFile });
  const three = await second.ends("三", sdkTotal(plus(T1, A, C)));
  assert.deepEqual(readRunFile(three)?.modelTokens, tokensOf(C.input, C.output), "only its own");
  near(readRunFile(three)?.costUsd, worth(C), "and its own cost");
  assert.equal(booked(stateAt(stateFile)), undefined, "taken off once, then cleared");
  assertEachOnce(stateFile, [one, cut, three], plus(T1, A, B, C));
});

test("a session whose first run was cut short after a complete response: the next result books the complete response once", async () => {
  const stateFile = newStateFile();
  seedPrices(stateFile);
  const t = scripted({ stateFile });
  // The measured sizes: the next result's total is the complete response and the run's own; the cut one is not in it.
  const complete: Totals = { input: 2, output: 78, cacheRead: 0, cacheWrite: 2454 };
  const cutOne: Totals = { input: 2, output: 2, cacheRead: 2454, cacheWrite: 109 };
  const own: Totals = { input: 2, output: 186, cacheRead: 2563, cacheWrite: 40 };
  const one = await t.cuts("一", [...responseOf("a1", complete), ...cutOf("b1", cutOne)]);
  assert.equal(stateAt(stateFile).sessionCostUsd, 0, "no baseline yet");
  assert.deepEqual(booked(stateAt(stateFile))?.modelTokens, tokensOfTotals(complete));
  const two = await t.ends("二", sdkTotal(plus(complete, own)));
  assert.deepEqual(readRunFile(two)?.modelTokens, tokensOfTotals(own));
  near(readRunFile(two)?.costUsd, worth(own), "its own cost");
  assertEachOnce(stateFile, [one, two], plus(complete, cutOne, own));
});

test("two runs cut short in a row add up what they booked, and the next result takes both off", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile });
  const one = await t.ends("一", sdkTotal(T1));
  const A2: Totals = { input: 70, output: 40 };
  const two = await t.cuts("二", [...responseOf("a1", A), ...cutOf("b1", B)]);
  const three = await t.cuts("三", [...responseOf("a2", A2), ...cutOf("b2", B)]);
  assert.deepEqual(booked(stateAt(stateFile))?.modelTokens, tokensOfTotals(plus(A, A2)));
  near(booked(stateAt(stateFile))?.usd, worth(A) + worth(A2), "the cost of both");
  const four = await t.ends("四", sdkTotal(plus(T1, A, A2, C)));
  assert.deepEqual(readRunFile(four)?.modelTokens, tokensOf(C.input, C.output));
  assertEachOnce(stateFile, [one, two, three, four], plus(T1, A, B, A2, B, C));
});

test("a complete response of a model with no remembered price: its tokens come off the next increment, its cost does not", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile });
  const one = await t.ends("一", sdkTotal(T1));
  const H: Totals = { input: 500, output: 100 };
  const two = await t.cuts("二", responseOf("h1", H, HAIKU));
  near(readRunFile(two)?.costUsd, 0, "no price, no estimated cost");
  const kept = booked(stateAt(stateFile));
  assert.equal(kept?.usd, 0);
  assert.deepEqual(kept?.modelUsd, {});
  assert.deepEqual(kept?.modelTokens, { [HAIKU]: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, webSearches: 0 } });

  // The total holds the Haiku response and the run's own Haiku call; its cost, never booked, is all new.
  const own = { input: 40, output: 4 };
  const haikuCost = 0.0015;
  const result: Priced = {
    result: "好",
    total_cost_usd: worth(plus(T1, C)) + haikuCost,
    modelUsage: {
      ...running("好", plus(T1, C), worth(plus(T1, C))).modelUsage,
      [HAIKU]: { inputTokens: 540, outputTokens: 104, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: haikuCost, contextWindow: 200_000, maxOutputTokens: 64_000 },
    },
  };
  const three = await t.ends("三", result);
  const run = readRunFile(three);
  assert.deepEqual(run?.modelTokens, { ...tokensOf(C.input, C.output), [HAIKU]: { input: own.input, output: own.output, cacheRead: 0, cacheWrite: 0, webSearches: 0 } });
  near(run?.modelCostUsd?.[HAIKU], haikuCost, "the cost of Haiku is booked whole");
  near(run?.costUsd, worth(C) + haikuCost, "the run's cost");
  near(sumCost([one, two, three]), worth(plus(T1, C)) + haikuCost, "every response once in cost");
});

test("a session whose tokens were unknown, cut short after a result: no tokens are kept, the cost is, and the next run's tokens are the increment of its total", async () => {
  const stateFile = newStateFile();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  // The state of an older version: a cost baseline and no token baseline.
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ owner: { sessionId: SESSION, model: "sonnet", sessionCostUsd: 0.005, sessionModelCostUsd: { [SONNET]: 0.005 }, totalCostUsd: 0.005, lastRunAt: new Date().toISOString(), unitPrices: { [SONNET]: PRICE } } }),
  );
  const stall = streamThenStall(responseOf("a1", A));
  let finishFirst!: () => void;
  const firstEnds = new Promise<void>((resolve) => (finishFirst = resolve));
  const T0: Totals = { input: 5000, output: 500 };
  const t = setup({
    stateFile,
    interruptMs: 20,
    turn: async (prompt, signal, live) => {
      if (prompt === "三") return sdkTotal(plus(T0, A, C));
      if (prompt !== "一") return stall.turn(prompt, signal, live);
      await firstEnds;
      return sdkTotal(T0);
    },
  });
  await t.send("一");
  await until("the first turn to start", () => t.agent.prompts.length === 1);
  await t.send("二");
  await until("the follow-up to be taken into the run", () => t.messages().some((m) => m.text === "二" && m.runId !== undefined));
  finishFirst();
  await stall.taken;
  await t.send("/stop");
  const id = t.taskId();
  await until("the run to stop", () => t.statusOf(id) === "stopped");
  assert.equal("modelTokens" in (readRunFile(id) ?? {}), false, "the run had no tokens");
  const kept = booked(stateAt(stateFile));
  near(kept?.usd, worth(A), "the cost was booked");
  assert.deepEqual(kept?.modelTokens, {}, "the tokens were not");

  await t.send("三");
  await until("the next run", () => t.finished(2));
  const next = readRunFile(t.taskId());
  assert.deepEqual(next?.modelTokens, tokensOfTotals(plus(A, C)), "nothing of the tokens is taken off: the response's were never booked");
  near(next?.costUsd, worth(C), "the cost is taken off");
});

test("a chat run cut short and a total that started again: nothing is taken off, and what was kept is cleared", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile });
  await t.ends("一", sdkTotal(T1));
  await t.cuts("二", [...responseOf("a1", A), ...cutOf("b1", B)]);
  assert.ok(booked(stateAt(stateFile)));
  const fresh: Totals = { input: 200, output: 20 };
  const three = await t.ends("三", sdkTotal(fresh));
  assert.deepEqual(readRunFile(three)?.modelTokens, tokensOf(200, 20), "all of the new total");
  near(readRunFile(three)?.costUsd, worth(fresh), "all of its cost");
  assert.equal(booked(stateAt(stateFile)), undefined);
});

test("a total that does not hold the complete response after all: no number goes below zero and the session is not booked whole", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile });
  await t.ends("一", sdkTotal(T1));
  await t.cuts("二", responseOf("a1", A));
  // It grew, so it did not start again, but by less than what was booked.
  const small: Totals = { input: 50, output: 10 };
  const three = await t.ends("三", sdkTotal(plus(T1, small)));
  const run = readRunFile(three);
  assert.equal(run?.costUsd, 0);
  assert.deepEqual(run?.modelTokens, {});
  assert.equal(booked(stateAt(stateFile)), undefined);
  assert.equal(stateAt(stateFile).sessionCostUsd, worth(plus(T1, small)), "and the baseline goes on from the total");
});

test("what a cut run kept goes with the session through /new and /resume, there and back", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile });
  await t.ends("一", sdkTotal(T1));
  await t.cuts("二", [...responseOf("a1", A), ...cutOf("b1", B)]);
  await t.chat("/new");
  let state = stateAt(stateFile);
  assert.equal(booked(state), undefined, "the new session has none");
  near(booked(state.previousSession as Record<string, unknown>)?.usd, worth(A), "the retired one keeps it");
  await t.chat("/resume");
  state = stateAt(stateFile);
  near(booked(state)?.usd, worth(A), "back in the active session");
  assert.deepEqual(booked(state)?.modelTokens, tokensOfTotals(A));
  assert.equal(state.previousSession, undefined);
  const three = await t.ends("三", sdkTotal(plus(T1, A, C)));
  assert.deepEqual(readRunFile(three)?.modelTokens, tokensOf(C.input, C.output));
});

test("a bot's chat cut short keeps what it booked under the bot's own record, and its next result takes it off", async () => {
  const stateFile = newStateFile();
  const t = scripted({ stateFile, bot: true });
  const one = await t.ends("一", sdkTotal(T1));
  const two = await t.cuts("二", [...responseOf("a1", A), ...cutOf("b1", B)]);
  const state = t.state();
  assert.equal(booked(state.owner), undefined, "not Alfred's");
  assert.deepEqual(booked(state["bot:tax"])?.modelTokens, tokensOfTotals(A));
  const three = await t.ends("三", sdkTotal(plus(T1, A, C)));
  assert.deepEqual(readRunFile(three)?.modelTokens, tokensOf(C.input, C.output));
  assert.equal(booked(t.state()["bot:tax"]), undefined);
  const all = plus(T1, A, B, C);
  near(sumCost([one, two, three]), worth(all), "the cost of the runs");
  near(t.state().owner?.spendDayUsd, worth(all), "the owner's day counts each once");
  near(t.state().owner?.spendMonthUsd, worth(all), "and the month");
});

test("a state file of an older version has no kept booking, and its sessions go on as before", async () => {
  const stateFile = newStateFile();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      owner: {
        sessionId: SESSION,
        model: "sonnet",
        sessionCostUsd: worth(T1),
        sessionModelCostUsd: { [SONNET]: worth(T1) },
        sessionModelTokens: { [SONNET]: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, webSearches: 0 } },
        totalCostUsd: worth(T1),
        lastRunAt: new Date().toISOString(),
        previousSession: { sessionId: "old", sessionCostUsd: 0.1 },
        unitPrices: { [SONNET]: PRICE },
      },
    }),
  );
  const t = scripted({ stateFile });
  const one = await t.ends("一", sdkTotal(plus(T1, C)));
  assert.deepEqual(readRunFile(one)?.modelTokens, tokensOf(C.input, C.output));
  await t.chat("/resume");
  assert.equal(stateAt(stateFile).sessionId, "old");
  assert.equal(stateAt(stateFile).sessionBooked, undefined);
});
