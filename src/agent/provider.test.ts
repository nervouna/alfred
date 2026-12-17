// The provider profiles (#584): the SDK's environment for each, the refusals at start, every tier turned into the active
// provider's model ID, and a stored session of another provider never resumed. This file starts on deepseek; a test that
// needs anthropic sets ALFRED_PROVIDER for its own length, since the profile is read on each call. No model is called.
// Environments are compared by their variables' names and by named values, never printed whole.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";

import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import type { Message, Run } from "../api/schema.ts";
import type { Outbound } from "../channels.ts";

// store.ts and config.ts read these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-provider-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_PROVIDER: "deepseek",
  ALFRED_DEEPSEEK_API_KEY: "sk-deepseek-test",
  ALFRED_ANTHROPIC_API_KEY: "sk-anthropic-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
});
delete process.env.ALFRED_COMPACT_TOKENS;
delete process.env.ALFRED_CHAT_PROVIDER;

const { MODELS, PROVIDERS, activeProvider, agentEnv, chatProvider, ensureProvider, managedPricingArgs, stopProvider, subagentDefinitions } = await import("./config.ts");
const { DEEPSEEK_PRICING, OPENAI_PRICING, pricingOverrides } = await import("./pricing.ts");
const { OPENAI_RESPONSES_URL } = await import("./openai/server.ts");
const { agentOptions, createAgentHandler, recordScan } = await import("./handler.ts");
const { extractModel, extractionOptions } = await import("./memory-scan.ts");
const { frictionOptions } = await import("../friction/generate.ts");
const { ideasOptions } = await import("../ideas/generate.ts");
const { EventLog } = await import("../events.ts");
const { listRunFiles } = await import("../runs.ts");

const FLASH = "deepseek-flash";
const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Runs `fn` with the given variables set (undefined deletes one), and puts them back after. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(what: string, done: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

// --- the environment ---------------------------------------------------------------------------------------------

/** What agentEnv() adds on top of the inherited variables, by name, with the provider's own. */
const FIXED = ["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", "CLAUDE_AGENT_SDK_CLIENT_APP", "ENABLE_PROMPT_CACHING_1H", "CLAUDE_CODE_FORK_SUBAGENT", "CLAUDE_CODE_AUTO_COMPACT_WINDOW"];
const PROVIDER_VARS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"];
/** Set on a provider with prices, so that Claude Code reads modelPricing from the --managed-settings Alfred passes (#585). */
const MANAGED = "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST";
/** Inherited variables that must not get through: the shell's key and base URL, Claude Code's entry point and both of Alfred's keys. */
const INHERITED = { ANTHROPIC_API_KEY: "sk-shell", ANTHROPIC_BASE_URL: "https://proxy.invalid", ANTHROPIC_SMALL_FAST_MODEL: "shell-model", CLAUDE_CODE_ENTRYPOINT: "claude-desktop", [MANAGED]: "1" };

/** The names agentEnv() is expected to pass through from this process: every one but the dropped families and the keys. */
function passedThrough(): string[] {
  return Object.keys(process.env).filter(
    (name) =>
      process.env[name] !== undefined &&
      !name.startsWith("ANTHROPIC_") &&
      !name.startsWith("CLAUDE") &&
      !["ALFRED_ANTHROPIC_API_KEY", "ALFRED_DEEPSEEK_API_KEY", "ALFRED_OPENAI_API_KEY"].includes(name),
  );
}

/** The problems with an environment's inherited part: a name missing or extra, or a value changed. Names only, never values. */
function inheritedProblems(env: Record<string, string>, extra: string[]): string[] {
  const expected = new Set([...passedThrough(), ...FIXED, ...extra]);
  const problems = [...expected].filter((name) => !(name in env)).map((name) => `missing ${name}`);
  problems.push(...Object.keys(env).filter((name) => !expected.has(name)).map((name) => `extra ${name}`));
  problems.push(...passedThrough().filter((name) => env[name] !== process.env[name]).map((name) => `changed ${name}`));
  return problems;
}

test("with ALFRED_PROVIDER unset the environment is today's: Alfred's Anthropic key, no base URL and no model variables", async () => {
  await withEnv({ ...INHERITED, ALFRED_PROVIDER: undefined }, () => {
    assert.equal(activeProvider().name, "anthropic");
    const env = agentEnv();
    assert.deepEqual(inheritedProblems(env, []), []);
    assert.ok(env.ANTHROPIC_API_KEY === "sk-anthropic-test", "the key is ALFRED_ANTHROPIC_API_KEY's");
    for (const name of PROVIDER_VARS) assert.equal(name in env, false, `${name} is not set`);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "100000");
  });
});

test("ALFRED_PROVIDER=anthropic gives the same environment as unset", async () => {
  await withEnv(INHERITED, async () => {
    const named = await withEnv({ ALFRED_PROVIDER: "anthropic" }, () => agentEnv());
    const unset = await withEnv({ ALFRED_PROVIDER: undefined }, () => agentEnv());
    const { ALFRED_PROVIDER: _named, ...rest } = named;
    assert.deepEqual(Object.keys(rest).sort(), Object.keys(unset).sort());
    assert.ok(Object.keys(unset).every((name) => rest[name] === unset[name]), "every value is the same");
  });
});

test("deepseek: its key as ANTHROPIC_API_KEY, its base URL, deepseek-flash for every tier and for the helper calls", async () => {
  await withEnv(INHERITED, () => {
    const env = agentEnv();
    assert.deepEqual(inheritedProblems(env, [...PROVIDER_VARS, MANAGED]), []);
    assert.equal(env[MANAGED], "1", "the SDK reads the prices Alfred hands it");
    assert.ok(env.ANTHROPIC_API_KEY === "sk-deepseek-test", "the key is ALFRED_DEEPSEEK_API_KEY's");
    assert.equal(env.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, FLASH);
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, FLASH);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, FLASH);
    assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, FLASH);
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  });
});

test("the profiles: anthropic has today's IDs and both capabilities, deepseek has Flash on every tier and neither", () => {
  assert.deepEqual(PROVIDERS.anthropic, {
    name: "anthropic",
    keyVar: "ALFRED_ANTHROPIC_API_KEY",
    models: { sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", haiku: "claude-haiku-5-5" },
    pdfDocuments: true,
    classifierGroups: "all",
  });
  assert.deepEqual(PROVIDERS.deepseek, {
    name: "deepseek",
    baseUrl: "https://api.deepseek.com/anthropic",
    keyVar: "ALFRED_DEEPSEEK_API_KEY",
    models: { sonnet: FLASH, opus: FLASH, haiku: FLASH },
    pdfDocuments: false,
    classifierGroups: ["tasks"],
    pricing: DEEPSEEK_PRICING,
  });
});

// --- refusals at start ---------------------------------------------------------------------------------------------

function quietOut(): Outbound {
  return { channel: "app", text: async () => {}, file: async () => "file" };
}

let handlers = 0;
const newHandler = (runQuery?: typeof query, stateFile = path.join(tmp, `state-${handlers}`, "agent-state.json")) => {
  const events = new EventLog(path.join(tmp, `events-${handlers++}`, "events.jsonl"));
  return { events, stateFile, handler: createAgentHandler({ out: quietOut(), events, stateFile, runQuery }) };
};

test("an unknown ALFRED_PROVIDER stops Alfred at start, naming the variable", async () => {
  await withEnv({ ALFRED_PROVIDER: "openrouter" }, () => {
    assert.throws(() => newHandler(), /ALFRED_PROVIDER must be one of anthropic, deepseek, openai, not "openrouter"/);
  });
});

test("a missing key of the chosen provider stops Alfred at start, naming its variable", async () => {
  await withEnv({ ALFRED_DEEPSEEK_API_KEY: undefined }, () => {
    assert.throws(() => newHandler(), /ALFRED_DEEPSEEK_API_KEY must be set/);
  });
  await withEnv({ ALFRED_PROVIDER: undefined, ALFRED_ANTHROPIC_API_KEY: undefined }, () => {
    assert.throws(() => newHandler(), /ALFRED_ANTHROPIC_API_KEY must be set/);
  });
  await withEnv({ ALFRED_PROVIDER: undefined, ALFRED_ANTHROPIC_API_KEY: "" }, () => {
    assert.throws(() => newHandler(), /ALFRED_ANTHROPIC_API_KEY must be set/);
  });
});

// --- a fake agent ---------------------------------------------------------------------------------------------------

interface Seen {
  options: Options;
  models: string[];
}

/** Stands in for the SDK's query(): each message gets an init with `session` and one result; a turn may wait for `gate`. */
function fakeAgent(session = "sess-1", reported?: { usage: Record<string, unknown>; totalUsd: number }) {
  const queries: Seen[] = [];
  let gate: Promise<void> | undefined;
  let waiting = 0;
  const runQuery = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const seen: Seen = { options: params.options ?? {}, models: [] };
    queries.push(seen);
    const outbox: object[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const push = (message: object) => {
      outbox.push(message);
      wake?.();
    };
    void (async () => {
      for await (const message of params.prompt) {
        push({ type: "system", subtype: "init", session_id: session });
        if (gate) {
          waiting++;
          await gate;
          waiting--;
        }
        const usage = reported?.usage ?? { inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.001 };
        push({
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 1,
          total_cost_usd: reported?.totalUsd ?? 0.001,
          modelUsage: { [seen.options.model ?? "none"]: usage },
          session_id: session,
          user_message_uuid: message.uuid,
          result: `echo: ${String(message.message.content)}`,
        });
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
    return Object.assign(messages(), {
      stopTask: async () => {},
      setModel: async (model: string) => void seen.models.push(model),
      interrupt: async () => ({ still_queued: [] }),
    });
  }) as unknown as typeof query;
  return {
    runQuery,
    queries,
    hold() {
      let release!: () => void;
      gate = new Promise((resolve) => (release = resolve));
      return () => {
        gate = undefined;
        release();
      };
    },
    waiting: () => waiting,
  };
}

/** A handler on the fake agent and a channel that keeps what it is sent. */
function setup(stateFile?: string, session?: string, reported?: Parameters<typeof fakeAgent>[1]) {
  const texts: string[] = [];
  const agent = fakeAgent(session, reported);
  const events = new EventLog(path.join(tmp, `events-${handlers}`, "events.jsonl"));
  const file = stateFile ?? path.join(tmp, `state-${handlers}`, "agent-state.json");
  handlers++;
  const out: Outbound = { channel: "app", text: async (text) => void texts.push(text), file: async () => "file" };
  const handler = createAgentHandler({ out, events, stateFile: file, runQuery: agent.runQuery });
  cleanups.push(() => handler.shutdown());
  const runs = (): Run[] => events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : []));
  const finished = (n: number) => runs().filter((r) => r.kind === "task" && r.status !== "running" && r.status !== "queued").length >= n;
  const send = (text: string) => handler.submit({ text, files: [] });
  const state = () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
  const messages = (): Message[] => events.readSince(0).flatMap((e) => (e.type === "message.created" ? [e.data] : []));
  return { handler, agent, texts, runs, messages, finished, send, state, stateFile: file };
}

// --- tier to ID ------------------------------------------------------------------------------------------------------

test("every tier is deepseek-flash: MODELS, the subagent definitions attended and unattended, the scan, friction and ideas runs", () => {
  assert.deepEqual({ ...MODELS }, { sonnet: FLASH, opus: FLASH, haiku: FLASH });
  for (const unattended of [false, true]) {
    for (const [name, agent] of Object.entries(subagentDefinitions({ unattended }))) assert.equal(agent.model, FLASH, `${name} unattended=${unattended}`);
  }
  assert.equal(extractModel(), FLASH);
  assert.equal(frictionOptions(new AbortController()).model, FLASH);
  assert.equal(ideasOptions(new AbortController(), "daily").model, FLASH);
});

test("the tiers follow the provider on each read: back on anthropic they are Claude IDs again", async () => {
  await withEnv({ ALFRED_PROVIDER: undefined }, () => {
    assert.deepEqual({ ...MODELS }, { sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", haiku: "claude-haiku-5-5" });
    assert.equal(extractModel(), "claude-haiku-5-5");
    assert.equal(subagentDefinitions().writer.model, "claude-opus-5-5");
  });
});

test("a scan's run record names deepseek-flash", async () => {
  const before = new Set(listRunFiles().map((r) => r.id));
  await recordScan(async () => ({ files: 1, messages: 1, applied: [], conflicts: 0, dropped: 0, costUsd: 0.001 }));
  const scan = listRunFiles().find((r) => !before.has(r.id) && r.kind === "scan");
  assert.equal(scan?.model, FLASH);
});

test("a chat run: the query's model and its subagents', setModel, the run record, and the /model and /status replies name deepseek-flash", async () => {
  const t = setup();
  await t.send("/model opus");
  assert.ok(t.texts.includes(`已切换到 opus（${FLASH}）。`), t.texts.join("|"));
  await t.send("/status");
  assert.ok(t.texts.some((text) => text.includes(`模型：opus（${FLASH}）`)), t.texts.join("|"));

  const release = t.agent.hold();
  await t.send("你好");
  await until("the live turn", () => t.agent.waiting() === 1);
  await t.send("/model haiku");
  assert.ok(t.texts.includes(`已切换到 haiku（${FLASH}），当前运行的下一轮起生效。`), t.texts.join("|"));
  release();
  await until("the run to end", () => t.finished(1));

  const [seen] = t.agent.queries;
  assert.equal(seen?.options.model, FLASH);
  assert.deepEqual(seen?.models, [FLASH], "setModel");
  for (const [name, agent] of Object.entries(seen?.options.agents ?? {})) assert.equal(agent.model, FLASH, name);
  const records = t.runs().filter((r) => r.kind === "task");
  assert.ok(records.length > 0 && records.every((r) => r.model === FLASH), JSON.stringify(records.map((r) => r.model)));
  const file = listRunFiles().find((r) => r.id === records[0]?.id);
  assert.equal(file?.model, FLASH);
  assert.deepEqual(Object.keys(file?.modelCostUsd ?? {}), [FLASH]);
});

// --- sessions across a switch ----------------------------------------------------------------------------------------

/** A state file whose owner has a stored session, with the given provider recorded (none for a session from before #584). */
function storedSession(provider: string | undefined): string {
  const file = path.join(tmp, `stored-${handlers++}`, "agent-state.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner = { sessionId: "sess-old", sessionStartedAt: new Date().toISOString(), model: "sonnet", sessionCostUsd: 0.5, totalCostUsd: 1, lastRunAt: new Date().toISOString(), ...(provider ? { sessionProvider: provider } : {}) };
  fs.writeFileSync(file, JSON.stringify({ owner }));
  return file;
}

const SWITCHED = "模型服务已从 anthropic 换成 deepseek，已开始新会话。";

test("a session started on anthropic is not resumed on deepseek: the run starts a new one, keeps the old for /resume, and says so once", async () => {
  const t = setup(storedSession("anthropic"));
  await t.send("还在吗");
  await until("the run to end", () => t.finished(1));
  assert.equal(t.agent.queries[0]?.options.resume, undefined, "the old session is not resumed");
  assert.deepEqual(t.texts.filter((text) => text === SWITCHED), [SWITCHED]);
  assert.ok(t.texts.includes("echo: 还在吗"), "the message gets a reply");
  const out = t.messages().filter((m) => m.direction === "out");
  assert.deepEqual(out.map((m) => [m.text, m.runId]), [[SWITCHED, undefined], ["echo: 还在吗", t.runs()[0]?.id]], "the notice has no run id, the reply has the run's");
  const owner = t.state().owner;
  assert.equal(owner?.sessionId, "sess-1");
  assert.equal(owner?.sessionProvider, "deepseek");
  assert.equal((owner?.previousSession as { sessionId?: string; sessionProvider?: string })?.sessionId, "sess-old");
  assert.equal((owner?.previousSession as { sessionProvider?: string })?.sessionProvider, "anthropic");
});

test("a session with no recorded provider counts as anthropic: resumed on anthropic, a new one on deepseek", async () => {
  await withEnv({ ALFRED_PROVIDER: undefined }, async () => {
    const t = setup(storedSession(undefined), "sess-old");
    await t.send("接着说");
    await until("the run to end", () => t.finished(1));
    assert.equal(t.agent.queries[0]?.options.resume, "sess-old");
    assert.ok(!t.texts.includes(SWITCHED));
  });
  const t = setup(storedSession(undefined));
  await t.send("接着说");
  await until("the run to end", () => t.finished(1));
  assert.equal(t.agent.queries[0]?.options.resume, undefined);
  assert.ok(t.texts.includes(SWITCHED));
});

test("a session started on deepseek is resumed on deepseek", async () => {
  const t = setup(storedSession("deepseek"), "sess-old");
  await t.send("接着说");
  await until("the run to end", () => t.finished(1));
  assert.equal(t.agent.queries[0]?.options.resume, "sess-old");
  assert.ok(!t.texts.includes(SWITCHED));
});

test("an old session of another provider is retired once, with the provider's notice and not the idle one", async () => {
  const file = storedSession("anthropic");
  const stale = JSON.parse(fs.readFileSync(file, "utf8"));
  stale.owner.lastRunAt = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(stale));
  const t = setup(file);
  await t.send("好久不见");
  await until("the run to end", () => t.finished(1));
  assert.equal(t.agent.queries[0]?.options.resume, undefined);
  assert.deepEqual(t.texts.filter((text) => text.includes("新会话")), [SWITCHED]);
  assert.equal((t.state().owner?.previousSession as { sessionId?: string })?.sessionId, "sess-old");
});

test("/resume back to the anthropic session on deepseek: the next run still starts a new session", async () => {
  const t = setup(storedSession("anthropic"));
  await t.send("一");
  await until("the first run", () => t.finished(1));
  await t.send("/resume");
  assert.equal(t.state().owner?.sessionId, "sess-old");
  await t.send("二");
  await until("the second run", () => t.finished(2));
  assert.equal(t.agent.queries[1]?.options.resume, undefined);
  assert.equal(t.texts.filter((text) => text === SWITCHED).length, 2);
});

test("restarted from anthropic onto deepseek on the same state: the next message runs in a new session and gets a reply, and the one after resumes it", async () => {
  const file = path.join(tmp, `restart-${handlers++}`, "agent-state.json");
  await withEnv({ ALFRED_PROVIDER: undefined }, async () => {
    const first = setup(file, "sess-claude");
    await first.send("你好");
    await until("the anthropic run", () => first.finished(1));
    assert.equal(first.state().owner?.sessionProvider, "anthropic");
    await first.handler.shutdown();
  });
  const second = setup(file, "sess-deepseek");
  await second.send("你好");
  await until("the deepseek run", () => second.finished(1));
  assert.equal(second.agent.queries[0]?.options.resume, undefined, "the anthropic session is not resumed");
  assert.ok(second.texts.includes("echo: 你好"));
  assert.equal(second.state().owner?.sessionId, "sess-deepseek");
  assert.equal(second.state().owner?.sessionProvider, "deepseek");
  await second.send("再来");
  await until("the next run", () => second.finished(2));
  assert.equal(second.agent.queries[1]?.options.resume, "sess-deepseek", "the deepseek session is resumed");
});

test("a bot's chat follows the same rule: its anthropic session is not resumed on deepseek", async () => {
  const { BotStore } = await import("../bots/store.ts");
  const file = storedSession(undefined);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored["bot:echo"] = { ...stored.owner, sessionProvider: "anthropic" };
  fs.writeFileSync(file, JSON.stringify(stored));
  const botDir = path.join(tmp, `bots-${handlers}`);
  const bots = new BotStore({ file: path.join(botDir, "bots.json"), events: new EventLog(path.join(botDir, "bots-events.jsonl")) });
  bots.create({ id: "echo", name: "回声", description: "Echoes.", instructions: "Echo.", model: "haiku", runBudgetUsd: 0.3, tools: [] });
  const texts: string[] = [];
  const agent = fakeAgent();
  const events = new EventLog(path.join(tmp, `events-${handlers++}`, "events.jsonl"));
  const out: Outbound = { channel: "app", text: async (text) => void texts.push(text), file: async () => "file" };
  const handler = createAgentHandler({ out, events, stateFile: file, runQuery: agent.runQuery, bots });
  cleanups.push(() => handler.shutdown());
  await handler.submit({ text: "在吗", files: [], botId: "echo" });
  await until("the bot's run", () => events.readSince(0).some((e) => e.type === "run.updated" && e.data.kind === "task" && e.data.status === "done"));
  assert.equal(agent.queries[0]?.options.resume, undefined);
  assert.equal(agent.queries[0]?.options.model, FLASH);
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(state["bot:echo"].sessionProvider, "deepseek");
  assert.equal(state.owner.sessionId, "sess-old", "Alfred's own record is untouched");
});

// --- the provider's prices handed to the SDK (#585) ------------------------------------------------------------------

/** The rates of Flash at either end of a query: the test cannot know which one was in force at the instant it started. */
const FLASH_RATES = ["2026-12-12T02:00:00Z", "2026-12-14T02:00:00Z"].map((at) => pricingOverrides(DEEPSEEK_PRICING, new Date(at))["deepseek-flash"]);

/** Problems with a query's options on deepseek: the variable, and --managed-settings holding both models' rows and nothing else. */
function pricedProblems(options: Options): string[] {
  const problems: string[] = [];
  if (options.env?.[MANAGED] !== "1") problems.push(`${MANAGED} is not 1`);
  const args = options.extraArgs ?? {};
  if (JSON.stringify(Object.keys(args)) !== '["managed-settings"]') problems.push(`extraArgs are ${JSON.stringify(Object.keys(args))}`);
  const managed = JSON.parse(args["managed-settings"] ?? "{}") as { modelPricing?: { overrides?: Record<string, unknown> } };
  if (JSON.stringify(Object.keys(managed)) !== '["modelPricing"]') problems.push(`the managed settings hold ${JSON.stringify(Object.keys(managed))}`);
  const overrides = managed.modelPricing?.overrides ?? {};
  if (JSON.stringify(Object.keys(overrides).sort()) !== '["deepseek-flash","deepseek-v4-pro"]') problems.push(`rows for ${JSON.stringify(Object.keys(overrides))}`);
  if (!FLASH_RATES.some((rates) => JSON.stringify(rates) === JSON.stringify(overrides["deepseek-flash"]))) problems.push("Flash's row is not one of its rates");
  return problems;
}

/** Problems with a query's options on anthropic: either the variable or any extraArgs at all. */
function unpricedProblems(options: Options): string[] {
  const problems: string[] = [];
  if (options.env && MANAGED in options.env) problems.push(`${MANAGED} is set`);
  if ("extraArgs" in options) problems.push("extraArgs is set");
  return problems;
}

const optionBuilders = (): Record<string, () => Options> => ({
  agentOptions: () => agentOptions({ out: quietOut(), model: "sonnet" }),
  extractionOptions: () => extractionOptions(0.1, new AbortController()),
  frictionOptions: () => frictionOptions(new AbortController()),
  ideasOptions: () => ideasOptions(new AbortController(), "daily"),
});

test("deepseek: a chat run's query has the variable and --managed-settings with DeepSeek's rows", async () => {
  const t = setup();
  await t.send("你好");
  await until("the run to end", () => t.finished(1));
  const [seen] = t.agent.queries;
  assert.ok(seen);
  assert.deepEqual(pricedProblems(seen.options), []);
});

test("deepseek: the options of every other query (tasks, revisions and asks share agentOptions; the scan, friction and ideas) are priced too", () => {
  for (const [name, build] of Object.entries(optionBuilders())) assert.deepEqual(pricedProblems(build()), [], name);
});

test("anthropic: no query gets the variable or any extraArgs, a chat run's included, even with the variable inherited", async () => {
  await withEnv({ ALFRED_PROVIDER: undefined, [MANAGED]: "1" }, async () => {
    for (const [name, build] of Object.entries(optionBuilders())) assert.deepEqual(unpricedProblems(build()), [], name);
    const t = setup();
    await t.send("你好");
    await until("the run to end", () => t.finished(1));
    const [seen] = t.agent.queries;
    assert.ok(seen);
    assert.deepEqual(unpricedProblems(seen.options), []);
    assert.equal(seen.options.model, "claude-sonnet-5-5");
  });
});

test("deepseek: a run's record and the owner's spend take the SDK's per-search charge off a managed result", async () => {
  // One search on a managed Flash row: the SDK reports the tokens' $0.0024 plus $0.01 (measured, #585).
  const usage = { inputTokens: 13_230, outputTokens: 656, cacheReadInputTokens: 7_296, cacheCreationInputTokens: 0, webSearchRequests: 1, costUSD: 0.0124, costBasis: "managed" };
  const t = setup(undefined, undefined, { usage, totalUsd: 0.0124 });
  await t.send("搜一下");
  await until("the run to end", () => t.finished(1));
  const record = t.runs().filter((r) => r.kind === "task").at(-1);
  const file = listRunFiles().find((r) => r.id === record?.id);
  assert.ok(Math.abs((file?.costUsd ?? NaN) - 0.0024) < 1e-12, String(file?.costUsd));
  assert.ok(Math.abs((file?.modelCostUsd?.[FLASH] ?? NaN) - 0.0024) < 1e-12, String(file?.modelCostUsd?.[FLASH]));
  assert.ok(Math.abs(Number(t.state().owner?.totalCostUsd) - 0.0024) < 1e-12, String(t.state().owner?.totalCostUsd));
});

// --- PDFs (#586) -----------------------------------------------------------------------------------------------------

/** The PreToolUse hooks' denial of a Read, as the main thread's call or a subagent's (with its agent id), or undefined when none denies it. */
async function readDenial(options: Options, input: Record<string, unknown>, subagent: boolean): Promise<string | undefined> {
  const call = { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: "", tool_name: "Read", tool_input: input, tool_use_id: "toolu_1", ...(subagent ? { agent_id: "a1", agent_type: "general-purpose" } : {}) };
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      const out = await hook(call as never, "toolu_1", { signal: new AbortController().signal });
      const decision = "hookSpecificOutput" in out ? out.hookSpecificOutput : undefined;
      if (decision && "permissionDecision" in decision && decision.permissionDecision === "deny") return decision.permissionDecisionReason ?? "";
    }
  }
  return undefined;
}

test("deepseek: a Read of a whole PDF is denied for the main agent and a subagent, telling it to read pages; Read with pages and of other files passes", async () => {
  const pdf = path.join(tmp, "workspace", "inbox", "report.pdf");
  for (const options of [agentOptions({ out: quietOut(), model: "sonnet" }), agentOptions({ out: quietOut(), model: "sonnet", task: { budgetUsd: 1 } })]) {
    for (const subagent of [false, true]) {
      const reason = await readDenial(options, { file_path: pdf }, subagent);
      assert.match(reason ?? "", /in page ranges with `pages`.*at most 20 pages per call: the pages come back as images.*Never rename, move, copy or convert the owner's file/, `subagent ${subagent}`);
      assert.equal(await readDenial(options, { file_path: pdf, pages: "1-20" }, subagent), undefined);
      assert.equal(await readDenial(options, { file_path: path.join(tmp, "workspace", "inbox", "notes.md") }, subagent), undefined);
    }
  }
});

test("anthropic: a Read of a whole PDF passes for the main agent and a subagent", async () => {
  await withEnv({ ALFRED_PROVIDER: "anthropic" }, async () => {
    const options = agentOptions({ out: quietOut(), model: "sonnet" });
    for (const subagent of [false, true]) assert.equal(await readDenial(options, { file_path: path.join(tmp, "workspace", "inbox", "report.pdf") }, subagent), undefined);
  });
});

// --- openai, through the in-process translator (#602) ------------------------------------------------------------------

const OPENAI_KEY = "sk-proj-real-openai-key-for-tests-0123456789";
const OPENAI = { ALFRED_PROVIDER: "openai", ALFRED_OPENAI_API_KEY: OPENAI_KEY };
const ASTRA = "gpt-6.3-astra";
const LUNA = "gpt-6-luna";

/** The names whose value holds the real key, anywhere in it: the answer must always be none. */
function holdingKey(values: Record<string, string | null | undefined>): string[] {
  return Object.entries(values)
    .filter(([, value]) => value?.includes(OPENAI_KEY))
    .map(([name]) => name);
}

/** Every file under `dir` whose content holds the real key, by path. */
function filesHoldingKey(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => fs.readFileSync(file).includes(OPENAI_KEY));
}

/** A POST of `body` to the translator at `base` with `token`, through http.request (fetch may be replaced in the test). */
function post(base: string, token: string, body: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-api-key": token } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("the openai profile: astra on sonnet and opus, luna on haiku, no PDFs, the tasks group on the classifier, OpenAI's prices, behind the translator", () => {
  assert.deepEqual(PROVIDERS.openai, {
    name: "openai",
    translator: true,
    keyVar: "ALFRED_OPENAI_API_KEY",
    models: { sonnet: ASTRA, opus: ASTRA, haiku: LUNA },
    pdfDocuments: false,
    classifierGroups: ["tasks"],
    pricing: OPENAI_PRICING,
  });
  assert.equal("baseUrl" in PROVIDERS.openai, false, "the base URL is the translator's, known only once it listens");
});

test("openai fails closed without its key: the handler refuses to start, no translator starts, agentEnv sends no other key", async () => {
  await withEnv({ ...OPENAI, ALFRED_OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: "sk-shell" }, async () => {
    assert.throws(() => newHandler(), /ALFRED_OPENAI_API_KEY must be set/);
    await assert.rejects(ensureProvider(), /ALFRED_OPENAI_API_KEY must be set/);
    assert.throws(() => agentEnv(), /ALFRED_OPENAI_API_KEY must be set/);
  });
  await withEnv({ ...OPENAI, ALFRED_OPENAI_API_KEY: "" }, async () => {
    await assert.rejects(ensureProvider(), /ALFRED_OPENAI_API_KEY must be set/);
  });
  await withEnv(OPENAI, () => {
    assert.throws(() => agentEnv(), /the openai translator is not running/, "no translator was left running by the refusals");
  });
});

test("openai: the CLI's environment and arguments hold the translator's URL and a placeholder, never the real key", async () => {
  await withEnv({ ...INHERITED, ...OPENAI }, async () => {
    await ensureProvider();
    try {
      const env = agentEnv();
      assert.deepEqual(inheritedProblems(env, [...PROVIDER_VARS, MANAGED]), []);
      assert.deepEqual(holdingKey(env), [], "no variable holds the key");
      assert.match(env.ANTHROPIC_API_KEY ?? "", /^alfred-local-[0-9a-f]{48}$/);
      assert.match(env.ANTHROPIC_BASE_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, ASTRA);
      assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, ASTRA);
      assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, LUNA);
      assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, LUNA);
      assert.equal(env[MANAGED], "1");
      for (const [name, build] of Object.entries(optionBuilders())) {
        const options = build();
        assert.deepEqual(holdingKey(options.env ?? {}), [], `${name}: env`);
        assert.deepEqual(holdingKey(options.extraArgs ?? {}), [], `${name}: arguments`);
      }
    } finally {
      await stopProvider();
    }
  });
});

test("openai: every query is priced at OpenAI's rows (costBasis managed), the scan, friction and ideas included", async () => {
  await withEnv(OPENAI, async () => {
    await ensureProvider();
    try {
      const rows = pricingOverrides(OPENAI_PRICING, new Date());
      assert.deepEqual(rows, {
        [ASTRA]: { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 20 },
        [LUNA]: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.25 },
      });
      for (const [name, build] of Object.entries(optionBuilders())) {
        const options = build();
        assert.equal(options.env?.[MANAGED], "1", name);
        assert.deepEqual(JSON.parse(options.extraArgs?.["managed-settings"] ?? "{}"), { modelPricing: { overrides: rows } }, name);
      }
      assert.deepEqual(Object.keys(managedPricingArgs().extraArgs ?? {}), ["managed-settings"]);
      assert.equal(frictionOptions(new AbortController()).model, ASTRA);
      assert.equal(extractModel(), LUNA);
    } finally {
      await stopProvider();
    }
  });
});

test("openai, the production path: the translator config.ts starts sends to OpenAI's own Responses endpoint with the real key", async () => {
  const realFetch = globalThis.fetch;
  const calls: { url: string; authorization: string | null }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({ id: "resp_p", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await withEnv(OPENAI, async () => {
      await ensureProvider();
      const env = agentEnv();
      const status = await post(env.ANTHROPIC_BASE_URL ?? "", env.ANTHROPIC_API_KEY ?? "", { model: ASTRA, max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
      assert.equal(status, 200);
      await stopProvider();
      await assert.rejects(post(env.ANTHROPIC_BASE_URL ?? "", env.ANTHROPIC_API_KEY ?? "", {}), /ECONNREFUSED/, "stopped, it listens no more");
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(calls, [{ url: OPENAI_RESPONSES_URL, authorization: `Bearer ${OPENAI_KEY}` }]);
  assert.equal(new URL(OPENAI_RESPONSES_URL).host, "api.openai.com");
});

test("openai: a chat run's query gets the translator, its record names astra, nothing in the state dir holds the key, and the handler's shutdown stops it", async () => {
  await withEnv(OPENAI, async () => {
    const t = setup();
    await t.send("你好");
    await until("the run to end", () => t.finished(1));
    const [seen] = t.agent.queries;
    assert.ok(seen);
    assert.equal(seen.options.model, ASTRA);
    assert.match(seen.options.env?.ANTHROPIC_BASE_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(holdingKey(seen.options.env ?? {}), []);
    assert.deepEqual(holdingKey(seen.options.extraArgs ?? {}), []);
    assert.equal(t.state().owner?.sessionProvider, "openai");
    assert.ok(t.runs().filter((r) => r.kind === "task").every((r) => r.model === ASTRA));
    assert.deepEqual(filesHoldingKey(tmp), [], "the state dir and the workspace");
    const base = seen.options.env?.ANTHROPIC_BASE_URL ?? "";
    await t.handler.shutdown();
    assert.throws(() => agentEnv(), /the openai translator is not running/);
    await assert.rejects(post(base, "x", {}), /ECONNREFUSED/);
  });
});

// --- the owner's chat on its own provider (#603) ------------------------------------------------------------------------

/** The instance on deepseek and the owner's chat on openai, both keys set. */
const SPLIT = { ALFRED_PROVIDER: "deepseek", ALFRED_CHAT_PROVIDER: "openai", ALFRED_OPENAI_API_KEY: OPENAI_KEY };
const DEEPSEEK_URL = "https://api.deepseek.com/anthropic";
const DEEPSEEK_KEY = "sk-deepseek-test";
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+$/;
const PLACEHOLDER = /^alfred-local-[0-9a-f]{48}$/;

/** The names whose value holds a piece of another provider's identity: its key, its URL or the translator's. Names only. */
function foreign(env: Readonly<Record<string, string | null | undefined>>, pieces: (string | RegExp)[]): string[] {
  return Object.entries(env)
    .filter(([, value]) => typeof value === "string" && pieces.some((piece) => (typeof piece === "string" ? value.includes(piece) : piece.test(value))))
    .map(([name]) => name);
}

/** Problems with an environment that must be on the openai chat: the translator's URL and placeholder, nothing of DeepSeek's. */
function chatEnvProblems(env: Readonly<Record<string, string | undefined>> | undefined): string[] {
  const problems: string[] = [];
  if (!LOOPBACK.test(env?.ANTHROPIC_BASE_URL ?? "")) problems.push("the base URL is not the translator's");
  if (!PLACEHOLDER.test(env?.ANTHROPIC_API_KEY ?? "")) problems.push("the key is not the translator's placeholder");
  if (env?.ANTHROPIC_DEFAULT_SONNET_MODEL !== ASTRA) problems.push("the sonnet tier is not astra");
  problems.push(...foreign(env ?? {}, [DEEPSEEK_KEY, "api.deepseek.com", OPENAI_KEY, FLASH]).map((name) => `${name} holds DeepSeek's key, URL or model, or the real OpenAI key`));
  return problems;
}

/** Problems with an environment that must be on deepseek: its URL and key, nothing of the translator's. */
function taskEnvProblems(env: Readonly<Record<string, string | undefined>> | undefined): string[] {
  const problems: string[] = [];
  if (env?.ANTHROPIC_BASE_URL !== DEEPSEEK_URL) problems.push("the base URL is not DeepSeek's");
  if (env?.ANTHROPIC_API_KEY !== DEEPSEEK_KEY) problems.push("the key is not ALFRED_DEEPSEEK_API_KEY's");
  if (env?.ANTHROPIC_DEFAULT_SONNET_MODEL !== FLASH) problems.push("the sonnet tier is not Flash");
  problems.push(...foreign(env ?? {}, [/alfred-local-/, /127\.0\.0\.1/, OPENAI_KEY, ASTRA, LUNA]).map((name) => `${name} holds the translator's placeholder or URL, or OpenAI's key or model`));
  return problems;
}

test("ALFRED_CHAT_PROVIDER: unset or empty is ALFRED_PROVIDER's profile; an unknown name throws, naming the variable", async () => {
  await withEnv({ ALFRED_CHAT_PROVIDER: undefined }, () => assert.equal(chatProvider().name, "deepseek"));
  await withEnv({ ALFRED_CHAT_PROVIDER: "" }, () => assert.equal(chatProvider().name, "deepseek"));
  await withEnv({ ALFRED_CHAT_PROVIDER: "openai" }, () => {
    assert.equal(chatProvider().name, "openai");
    assert.equal(activeProvider().name, "deepseek", "the instance's stays");
  });
  await withEnv({ ALFRED_CHAT_PROVIDER: "gpt" }, () => assert.throws(() => chatProvider(), /ALFRED_CHAT_PROVIDER must be one of anthropic, deepseek, openai, not "gpt"/));
});

test("invariant: a chat run's and a task run's options, built in one process, each hold only their own provider's key or placeholder and base URL", async () => {
  await withEnv({ ...INHERITED, ...SPLIT }, async () => {
    await ensureProvider(chatProvider());
    try {
      // Side by side, interleaved: chat, task, chat, task.
      const chatEnv = agentEnv(chatProvider());
      const taskEnv = agentEnv(activeProvider());
      assert.deepEqual(chatEnvProblems(chatEnv), [], "agentEnv of the chat");
      assert.deepEqual(taskEnvProblems(taskEnv), [], "agentEnv of the instance");
      assert.deepEqual(taskEnvProblems(agentEnv()), [], "agentEnv with no profile is the instance's");
      const ask = async () => ({ cancelled: true as const });
      const chat = agentOptions({ out: quietOut(), model: "sonnet", ask });
      const task = agentOptions({ out: quietOut(), model: "sonnet", task: { budgetUsd: 1 } });
      const chat2 = agentOptions({ out: quietOut(), model: "haiku", ask });
      const others: Record<string, Options> = {
        task,
        revision: agentOptions({ out: quietOut(), model: "sonnet", revision: { budgetUsd: 1 } }),
        "bot chat": agentOptions({ out: quietOut(), model: "sonnet", ask, bot: { id: "echo", name: "回声", description: "d", instructions: "i", model: "haiku", runBudgetUsd: 0.3, tools: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" } }),
        ...Object.fromEntries(Object.entries(optionBuilders()).filter(([name]) => name !== "agentOptions").map(([name, build]) => [name, build()])),
      };
      for (const [name, options] of Object.entries({ chat, chat2 })) {
        assert.deepEqual(chatEnvProblems(options.env), [], `${name}: env`);
        assert.deepEqual(foreign(options.extraArgs ?? {}, [OPENAI_KEY, FLASH]), [], `${name}: arguments price OpenAI's models only`);
        assert.ok([ASTRA, LUNA].includes(options.model ?? ""), `${name}: model`);
        for (const [role, agent] of Object.entries(options.agents ?? {})) assert.ok([ASTRA, LUNA].includes(agent.model ?? ""), `${name}: subagent ${role}`);
      }
      assert.equal(chat2.model, LUNA);
      for (const [name, options] of Object.entries(others)) {
        assert.deepEqual(taskEnvProblems(options.env), [], `${name}: env`);
        assert.deepEqual(foreign(options.extraArgs ?? {}, [OPENAI_KEY, ASTRA, LUNA]), [], `${name}: arguments price DeepSeek's models only`);
        assert.equal(options.model, FLASH, `${name}: model`);
        for (const [role, agent] of Object.entries(options.agents ?? {})) assert.equal(agent.model, FLASH, `${name}: subagent ${role}`);
      }
      assert.equal(extractModel(), FLASH, "the memory scan's model");
    } finally {
      await stopProvider();
    }
  });
});

test("the translator runs only for a provider in use that needs it: none with the chat on deepseek, and a chat on openai fails closed without it", async () => {
  await withEnv({ ALFRED_CHAT_PROVIDER: undefined, ALFRED_OPENAI_API_KEY: OPENAI_KEY }, async () => {
    const t = setup();
    await t.send("你好");
    await until("the run to end", () => t.finished(1));
    assert.deepEqual(taskEnvProblems(t.agent.queries[0]?.options.env), []);
    assert.throws(() => agentEnv(PROVIDERS.openai), /the openai translator is not running/, "no translator started");
  });
  await withEnv(SPLIT, () => {
    assert.throws(() => agentOptions({ out: quietOut(), model: "sonnet", ask: async () => ({ cancelled: true as const }) }), /the openai translator is not running/);
  });
});

/** A handler on the fake agent with a task store and a bot store, the instance on deepseek and the chat on openai. */
async function splitSetup(stateFile?: string) {
  const { TaskStore } = await import("../tasks/store.ts");
  const { BotStore } = await import("../bots/store.ts");
  const dir = path.join(tmp, `split-${handlers}`);
  const storeEvents = new EventLog(path.join(dir, "stores.jsonl"));
  const tasks = new TaskStore({ file: path.join(dir, "tasks.json"), events: storeEvents });
  const bots = new BotStore({ file: path.join(dir, "bots.json"), events: storeEvents });
  bots.create({ id: "echo", name: "回声", description: "Echoes.", instructions: "Echo.", model: "haiku", runBudgetUsd: 0.3, tools: [] });
  const texts: string[] = [];
  const agent = fakeAgent();
  const events = new EventLog(path.join(tmp, `events-${handlers}`, "events.jsonl"));
  const file = stateFile ?? path.join(tmp, `state-${handlers}`, "agent-state.json");
  handlers++;
  const out: Outbound = { channel: "app", text: async (text) => void texts.push(text), file: async () => "file" };
  const handler = createAgentHandler({ out, events, stateFile: file, runQuery: agent.runQuery, tasks, bots });
  cleanups.push(() => handler.shutdown());
  const runs = (): Run[] => [...new Map(events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [[e.data.id, e.data] as const] : []))).values()];
  const done = (pick: (r: Run) => boolean) => runs().some((r) => pick(r) && r.status !== "running" && r.status !== "queued");
  const state = () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
  return { handler, agent, texts, runs, done, state, tasks };
}

test("a chat run on the chat provider; a task run and a bot's chat run on the instance provider, in one handler", async () => {
  await withEnv(SPLIT, async () => {
    const t = await splitSetup();
    await t.handler.submit({ text: "你好", files: [] });
    await until("the chat run", () => t.done((r) => r.kind === "task" && !r.taskId && !r.botId));
    const task = t.tasks.create({ title: "日报", brief: "Write the brief.", schedule: { kind: "daily", time: "23:00" }, model: "haiku" }, "manual");
    assert.equal(t.handler.runTask(task.id), true);
    await until("the task run", () => t.done((r) => r.taskId === task.id));
    await t.handler.submit({ text: "在吗", files: [], botId: "echo" });
    await until("the bot's run", () => t.done((r) => r.botId === "echo"));

    const byEnv = (pick: (env: Readonly<Record<string, string | undefined>>) => boolean) => t.agent.queries.filter((q) => pick(q.options.env ?? {}));
    assert.equal(t.agent.queries.length, 3);
    const [chat, taskQuery, botQuery] = t.agent.queries;
    assert.deepEqual(chatEnvProblems(chat?.options.env), [], "the chat");
    assert.equal(chat?.options.model, ASTRA);
    assert.deepEqual(taskEnvProblems(taskQuery?.options.env), [], "the task");
    assert.equal(taskQuery?.options.model, FLASH);
    assert.deepEqual(taskEnvProblems(botQuery?.options.env), [], "the bot's chat");
    assert.equal(botQuery?.options.model, FLASH);
    assert.equal(byEnv((env) => LOOPBACK.test(env.ANTHROPIC_BASE_URL ?? "")).length, 1);

    const records = t.runs();
    assert.deepEqual(records.filter((r) => r.kind === "task" && !r.taskId && !r.botId).map((r) => r.model), [ASTRA], "the chat's record");
    assert.deepEqual(records.filter((r) => r.taskId === task.id).map((r) => r.model), [FLASH], "the task's record");
    assert.deepEqual(records.filter((r) => r.botId === "echo").map((r) => r.model), [FLASH], "the bot's record");
    assert.equal(t.state().owner?.sessionProvider, "openai");
    assert.equal(t.state()["bot:echo"]?.sessionProvider, "deepseek");
    assert.deepEqual(filesHoldingKey(tmp), [], "nothing on disk holds the OpenAI key");
  });
});

test("the owner's /model and /status name the chat provider's IDs, and a live chat run moves to its tier there", async () => {
  await withEnv(SPLIT, async () => {
    const t = await splitSetup();
    await t.handler.submit({ text: "/model opus", files: [] });
    assert.ok(t.texts.includes(`已切换到 opus（${ASTRA}）。`), t.texts.join("|"));
    await t.handler.submit({ text: "/status", files: [] });
    assert.ok(t.texts.some((text) => text.includes(`模型：opus（${ASTRA}）`)), t.texts.join("|"));
    const release = t.agent.hold();
    await t.handler.submit({ text: "你好", files: [] });
    await until("the live turn", () => t.agent.waiting() === 1);
    await t.handler.submit({ text: "/model haiku", files: [] });
    release();
    await until("the run to end", () => t.done((r) => r.kind === "task" && !r.taskId && !r.botId));
    assert.deepEqual(t.agent.queries[0]?.models, [LUNA], "setModel");
    assert.ok(t.texts.includes(`已切换到 haiku（${LUNA}），当前运行的下一轮起生效。`), t.texts.join("|"));
  });
});

test("a chat session started on deepseek is retired with the notice when the chat moves to openai; a bot's deepseek session is resumed", async () => {
  const file = storedSession("deepseek");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored["bot:echo"] = { ...stored.owner, sessionId: "sess-bot" };
  fs.writeFileSync(file, JSON.stringify(stored));
  await withEnv(SPLIT, async () => {
    const t = await splitSetup(file);
    await t.handler.submit({ text: "还在吗", files: [] });
    await until("the chat run", () => t.done((r) => r.kind === "task" && !r.taskId && !r.botId));
    await t.handler.submit({ text: "在吗", files: [], botId: "echo" });
    await until("the bot's run", () => t.done((r) => r.botId === "echo"));
    assert.equal(t.agent.queries[0]?.options.resume, undefined, "the chat's deepseek session is not resumed on openai");
    assert.deepEqual(t.texts.filter((text) => text.includes("新会话")), ["模型服务已从 deepseek 换成 openai，已开始新会话。"]);
    assert.equal(t.state().owner?.sessionProvider, "openai");
    assert.equal(t.agent.queries[1]?.options.resume, "sess-bot", "the bot's stays on the instance provider");
  });
});

test("a missing key of either provider stops Alfred at start, naming its variable", async () => {
  await withEnv({ ...SPLIT, ALFRED_OPENAI_API_KEY: undefined }, () => {
    assert.throws(() => newHandler(), /ALFRED_OPENAI_API_KEY must be set/);
  });
  await withEnv({ ...SPLIT, ALFRED_DEEPSEEK_API_KEY: undefined }, () => {
    assert.throws(() => newHandler(), /ALFRED_DEEPSEEK_API_KEY must be set/);
  });
  await withEnv({ ...SPLIT, ALFRED_CHAT_PROVIDER: "gpt" }, () => {
    assert.throws(() => newHandler(), /ALFRED_CHAT_PROVIDER must be one of/);
  });
});
