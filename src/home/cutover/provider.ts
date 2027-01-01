import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, type AssistantMessage, type StreamFunction } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { z } from "zod";

import { splitReply } from "../../agent/reply.ts";
import { looksLikeSecret } from "../../agent/secret.ts";
import { readProviderResult } from "../providers/index.ts";
import { meter } from "./provider-usage.ts";

export interface ReplyOptions {
  model: string;
  apiKey: string;
  instructions: string;
  messages: readonly { role: "user" | "assistant"; text: string }[];
  directory: string;
  requestId: string;
  signal: AbortSignal;
  maxOutputTokens: number;
}

export interface Reply {
  text?: string;
  micros: number | null;
}

type Transport = (request: Request) => Promise<Response>;
const provider = openaiProvider();
const endpoint = "https://api.openai.com/v1/responses";
const maxBytes = 65_536;
const maxMessages = 128;

export function secret(text: string) {
  return looksLikeSecret(text) || /\bBearer\s+\S+/i.test(text);
}

function plain(text: string) {
  return typeof text === "string" && text.trim().length > 0 && text.isWellFormed() && !text.includes("\0") && !secret(text);
}

function encode({ instructions, messages, model, apiKey, maxOutputTokens }: ReplyOptions) {
  if (!plain(instructions) || !Array.isArray(messages) || messages.length > maxMessages || messages.at(-1)?.role !== "user") {
    throw new Error("Expected a bounded text conversation");
  }
  const input = [{ role: "developer", content: instructions }];
  for (const { role, text } of messages) {
    if ((role !== "user" && role !== "assistant") || !plain(text)) throw new Error("Invalid chat input");
    input.push({ role, content: text });
  }
  function serialize() {
    return JSON.stringify({
      model, input, store: false, stream: true, service_tier: "default", max_output_tokens: maxOutputTokens,
      prompt_cache_options: { mode: "explicit", ttl: "30m" },
    });
  }
  let body = serialize();
  while (Buffer.byteLength(body) > maxBytes && input.length >= 4) {
    if (input[1]?.role !== "user" || input[2]?.role !== "assistant") break;
    input.splice(1, 2);
    body = serialize();
  }
  const bytes = Buffer.byteLength(body);
  if (bytes > maxBytes || body.includes(apiKey)) throw new Error("Unusable chat input");
  return { body, inputLimit: bytes + 4096 + input.length * 64 };
}

function reserveFile(directory: string, requestId: string) {
  const stat = lstatSync(directory);
  if (!isAbsolute(directory) || !stat.isDirectory() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 || realpathSync.native(directory) !== directory) {
    throw new Error("Private reply directory required");
  }
  const path = join(directory, requestId + ".sqlite");
  closeSync(openSync(path, "wx", 0o600));
  return path;
}

async function turn(path: string, requestId: string, model: string, input: string, models: ReturnType<typeof createModels>) {
  const storage = await openNodeSqliteStorage(path);
  let harness: Harness | undefined;
  try {
    harness = await Harness.open(storage, {
      models, registry: createRegistry(), settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } },
    }, context);
    const root = await harness.root(context, { agent: { model: { provider: "openai", modelId: model }, maxTurns: 1 } });
    const submission = await root.submit({ type: "input", requestId, content: input }, context);
    const result = await submission.wait(context);
    if (result.type !== "input" || result.status !== "done" || result.requestId !== requestId) return;
    const entry = await root.commit(tx => tx.entry(AssistantEntry, result.answer), context);
    const answer = entry?.model?.[0];
    if (answer?.role !== "assistant" || answer.stopReason !== "stop" || answer.content.length !== 1) return;
    const part = answer.content[0];
    if (part?.type === "text") return part.text;
  } finally {
    if (harness) await harness.close(context);
    else await storage.close(context);
  }
}

function failure(model: string): AssistantMessage {
  return {
    role: "assistant", api: "openai-responses", provider: "openai", model, content: [], timestamp: Date.now(),
    stopReason: "error", errorMessage: "Reply unavailable",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function replyModel({ model, apiKey, maxOutputTokens, requestId }: ReplyOptions) {
  const selected = provider.getModels().find(item => item.id === model);
  if (!selected || selected.api !== "openai-responses" || selected.provider !== "openai" ||
      selected.baseUrl + "/responses" !== endpoint || !z.uuid().safeParse(requestId).success ||
      !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 16 || maxOutputTokens > selected.maxTokens ||
      typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey)) {
    throw new Error("Invalid reply configuration");
  }
  return selected;
}

export function prepareReply(options: ReplyOptions, transport: Transport = fetch) {
  const { model, apiKey, maxOutputTokens, requestId, signal, directory } = options;
  const selected = replyModel(options);
  const { body, inputLimit } = encode(options);
  const input = options.messages.at(-1)!.text;
  const receipt = meter(model, selected.cost, inputLimit, maxOutputTokens);
  let invoked = false;
  let sent = false;
  let approved: string | undefined;

  async function invoke(permit?: () => boolean): Promise<Reply> {
    if (invoked) throw new Error("Reply already invoked");
    invoked = true;
    if (signal.aborted) return { micros: 0 };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    const models = createModels();
    const stream: StreamFunction = (target, transcript, generation) => {
      const events = createAssistantMessageEventStream();
      const abort = generation?.signal ? AbortSignal.any([generation.signal, deadline]) : deadline;
      async function respond() {
        if (sent || target.id !== model || target.provider !== "openai") return;
        let reply: AssistantMessage | undefined;
        const result = await readProviderResult(abort, async params => {
          reply = await provider.streamSimple(selected, transcript, {
            ...params, apiKey, maxTokens: maxOutputTokens,
            onPayload: () => JSON.parse(body),
            async onProviderStreamEvent(value, destination) {
              receipt.observe(value);
              await params.onProviderStreamEvent?.(value, destination);
            },
            async fetch(url, init) {
              if (sent || String(url) !== endpoint || init?.method !== "POST" || init.body !== body) {
                throw new Error("Unexpected provider request");
              }
              const request = new Request(endpoint, {
                method: "POST", body, signal: params.signal, redirect: "error",
                headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
              });
              params.signal.throwIfAborted();
              if (permit && !permit()) throw new Error("Dispatch refused");
              sent = true;
              return transport(request);
            },
          }).result();
          return reply;
        });
        if (abort.aborted || !reply || result.outcome.kind !== "answer" || !receipt.accepted() ||
            !result.usage?.consistent || result.usage.costUsd === null) return;
        const { text } = result.outcome;
        if (!plain(text) || text.includes(apiKey) || !splitReply(text).length) return;
        approved = text;
        const { api, provider: name, timestamp, usage } = reply;
        return {
          role: "assistant", api, provider: name, model, timestamp, usage,
          content: [{ type: "text", text }], stopReason: "stop",
        } satisfies AssistantMessage;
      }
      function fail() {
        events.push({ type: "error", reason: "error", error: failure(model) });
      }
      void respond().then(message => {
        if (!message) return fail();
        events.push({ type: "done", reason: "stop", message });
      }, fail);
      return events;
    };
    models.setProvider({
      id: "openai", name: provider.name, getModels: () => [selected],
      auth: { apiKey: { name: "OpenAI", resolve: async () => ({ auth: { apiKey } }) } },
      stream, streamSimple: stream,
    });
    try {
      const path = reserveFile(directory, requestId);
      const text = await turn(path, requestId, model, input, models);
      if (!deadline.aborted && text && text === approved) return { text, micros: receipt.charge() };
    } catch {
      return { micros: sent ? receipt.charge() : 0 };
    }
    return { micros: sent ? receipt.charge() : 0 };
  }

  return { maxMicros: receipt.maxMicros, invoke };
}
