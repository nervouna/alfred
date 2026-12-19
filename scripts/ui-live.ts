import { randomUUID } from "node:crypto";

import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { OPENAI_PRICING } from "../src/agent/pricing.ts";
import { liveModel as model, maxRequests, maxServices } from "./ios-ci/inventory.ts";

const runBudget = 0.3;
const serviceBudget = 3 / maxServices;
const contextWindow = 1_050_000;
const maxOutput = 4096;
const invalid = "invalid live UI interaction";

function upperCostUsd(input: number, output: number) {
  const rates = OPENAI_PRICING.models[model];
  if (!rates || !Number.isSafeInteger(input) || !Number.isSafeInteger(output) ||
      input <= 0 || input > contextWindow || output <= 0 || output > maxOutput) throw new Error(invalid);
  const long = input > 272_000;
  const defaultCacheWrite = rates.cacheWrite5m * (long ? 2 : 1);
  const completion = rates.output * (long ? 1.5 : 1);
  const regionalMultiplier = 1.1;
  return (input * defaultCacheWrite + output * completion) * regionalMultiplier / 1_000_000;
}

function isolate() {
  if (!process.argv.slice(2).includes("--ui-live")) return;
  const { PATH, HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE, ALFRED_PROVIDER, ALFRED_CHAT_PROVIDER } = process.env;
  const key = process.env.ALFRED_OPENAI_API_KEY?.trim();
  delete process.env.ALFRED_OPENAI_API_KEY;
  process.env = {
    PATH, HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE, ALFRED_PROVIDER, ALFRED_CHAT_PROVIDER,
    ALFRED_OPENAI_API_KEY: randomUUID(),
    ALFRED_MEMORY_SCAN_MINUTES: "0",
    ALFRED_MAX_BUDGET_USD: String(runBudget),
    ALFRED_DAILY_BUDGET_USD: String(serviceBudget),
    ALFRED_MONTHLY_BUDGET_USD: String(serviceBudget),
    ALFRED_LOG: "error",
  };
  return key;
}

const key = isolate();

interface Completion {
  status: string;
  model: string;
  service_tier: string;
  usage: { input_tokens: number; output_tokens: number };
  error?: unknown;
  output: { type: string; role?: string; content?: { type: string; text?: string }[] }[];
}

function observeStream(response: Response, completed: (result: Completion) => void) {
  if (!response.body) throw new Error(invalid);
  let complete = false;
  let buffer = "";
  const decoder = new TextDecoder();
  function frame(value: string) {
    const data = value.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("");
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data);
    if (complete || ["response.failed", "response.incomplete", "error"].includes(event.type)) throw new Error(invalid);
    if (event.type === "response.completed") {
      completed(event.response);
      complete = true;
    }
  }
  const checked = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        frame(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (buffer.trim()) frame(buffer);
      if (!complete) throw new Error(invalid);
    },
  });
  return new Response(response.body.pipeThrough(checked), { headers: { "content-type": "text/event-stream" } });
}

export async function startLiveUI() {
  if (!key || process.env.ALFRED_PROVIDER !== "openai" || process.env.ALFRED_CHAT_PROVIDER !== "openai") throw new Error(invalid);
  const { PROVIDERS, agentEnv, ensureProvider, FILE_TOOLS } = await import("../src/agent/config.ts");
  const { OPENAI_RESPONSES_URL } = await import("../src/agent/openai/server.ts");
  const { sharedEventLog } = await import("../src/events.ts");
  const { log } = await import("../src/log.ts");
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const profile = { ...PROVIDERS.openai, models: { haiku: model, sonnet: model, opus: model } };
  if (PROVIDERS.openai.models.haiku !== model) throw new Error(invalid);
  await ensureProvider(profile);

  let failed = false;
  log.error = () => {
    failed = true;
    console.error("[ui-live] stack error");
  };
  const reservation = upperCostUsd(contextWindow, maxOutput);
  let remaining = serviceBudget;
  let requests = 0;
  let responses = 0;
  let texts = 0;
  let answers = 0;
  let stopped = 0;
  let cancelledQuestions = 0;
  const shutdown = new AbortController();
  function completed(result: Completion) {
    if (result.status !== "completed" || result.model !== model || result.error || result.service_tier !== "default") throw new Error(invalid);
    const cost = upperCostUsd(result.usage.input_tokens, result.usage.output_tokens);
    const text = result.output.some(item => item.type === "message" && item.role === "assistant" &&
      item.content?.some(part => part.type === "output_text" && part.text?.trim()));
    if (text) texts++;
    else if (!result.output.some(item => item.type === "function_call")) throw new Error(invalid);
    remaining += reservation - cost;
    responses++;
  }

  const send = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    try {
      if (failed || url !== OPENAI_RESPONSES_URL || init?.method !== "POST" || typeof init.body !== "string" ||
          new Headers(init.headers).get("authorization") !== "Bearer " + process.env.ALFRED_OPENAI_API_KEY) throw new Error(invalid);
      const body = JSON.parse(init.body);
      if (remaining < reservation || requests >= maxRequests || body.model !== model || body.store !== false || body.prompt_cache_options ||
          body.tools?.some((tool: { type: string }) => tool.type !== "function")) throw new Error(invalid);
      body.service_tier = "default";
      body.max_output_tokens = Math.min(body.max_output_tokens ?? maxOutput, maxOutput);
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000), ...(init.signal ? [init.signal] : [])]);
      signal.throwIfAborted();
      remaining -= reservation;
      requests++;
      const response = await send(OPENAI_RESPONSES_URL, {
        method: "POST", redirect: "error", body: JSON.stringify(body), signal,
        headers: { authorization: "Bearer " + key, "content-type": "application/json", "accept-encoding": "identity" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(invalid);
      }
      if (body.stream) return observeStream(response, completed);
      const result = await response.json() as Completion;
      completed(result);
      return Response.json(result);
    } catch {
      failed = true;
      return new Response(invalid, { status: 400 });
    }
  };

  async function* observe(source: Query, before: number): AsyncGenerator<SDKMessage, void> {
    for await (const message of source) {
      if (message.type === "result") {
        if (message.subtype === "success" && !message.is_error && message.result.trim() && texts > before && texts > answers) {
          answers++;
          before = texts;
        } else if (message.subtype !== "error_during_execution" || message.terminal_reason !== "aborted_tools") {
          failed = true;
        }
      }
      yield message;
    }
  }

  const permitted = new Set([...FILE_TOOLS, "AskUserQuestion", "mcp__alfred__deliver", "mcp__alfred__reply_annotation"]);
  const runQuery: typeof query = ({ prompt, options }) => {
    if (failed || options?.model !== model || !Array.isArray(options.tools) || !options.mcpServers?.alfred) throw new Error(invalid);
    const allowed = options.allowedTools ?? [];
    const before = texts;
    const source = query({ prompt, options: {
      ...options,
      env: { ...agentEnv(profile), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      maxBudgetUsd: Math.min(options.maxBudgetUsd ?? runBudget, runBudget),
      maxTurns: Math.min(options.maxTurns ?? 12, 12),
      agentProgressSummaries: false,
      promptSuggestions: false,
      tools: options.tools.filter(name => permitted.has(name)),
      allowedTools: allowed.filter(name => permitted.has(name)),
      disallowedTools: [...(options.disallowedTools ?? []), ...allowed.filter(name => !permitted.has(name))],
      agents: undefined,
      plugins: [],
      skills: [],
      strictMcpConfig: true,
      mcpServers: { alfred: options.mcpServers.alfred },
    } });
    return Object.assign(observe(source, before), {
      interrupt: () => source.interrupt(),
      stopTask: (id: string) => source.stopTask(id),
      setModel: async (id: string) => {
        if (id !== model) throw new Error(invalid);
        await source.setModel(id);
      },
    }) as Query;
  };

  sharedEventLog().subscribe(event => {
    if (event.type === "question.answered" && event.data.cancelled) cancelledQuestions++;
    if (event.type !== "run.updated") return;
    const run = event.data;
    if (run.status === "running" || run.status === "queued") return;
    if (run.model !== model || run.status === "failed" || run.status === "lost" || requests !== responses) failed = true;
    if (run.status === "stopped") {
      stopped++;
      if (stopped > cancelledQuestions) failed = true;
    }
    console.log(failed ? "[ui-live] failed" : "[ui-live] " + run.status);
  });
  return {
    handler: {
      runQuery,
      scanTranscripts: async () => ({ files: 0, messages: 0, applied: [], conflicts: 0, dropped: 0, costUsd: 0, skipped: "ui-live" }),
    },
    abort: () => shutdown.abort(),
    report() {
      if (failed || requests !== responses || !answers || stopped !== cancelledQuestions) throw new Error(invalid);
      console.log("[ui-live] " + JSON.stringify({ model, requests, answers, stopped }));
    },
  };
}
