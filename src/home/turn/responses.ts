import type { AssistantMessage, AssistantMessageEvent, TranscriptContext } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import { readProviderResult, type ProviderResult } from "../providers/index.ts";
import type { ImageAttempt } from "./image-attempt.ts";
import { responsesDestination, type ModelCall } from "./runtime.ts";
import type { SearchAttempt } from "./search.ts";

export type ResponsesFixture = (request: Request) => Promise<Response>;

const baseUrl = "https://responses.invalid";
const maxInputBytes = 3072;
const maxInputTokens = 3072;
const maxOutputTokens = 1024;
const requestMicros = maxInputTokens + maxOutputTokens;

function charge(usage: ProviderResult["usage"], terminals: number) {
  if (terminals !== 1 || !usage?.consistent || usage.costUsd === null) return null;
  const { inputTokens, outputTokens, totalTokens } = usage;
  if (inputTokens === null || outputTokens === null || totalTokens === null) return null;
  if (totalTokens > requestMicros) return totalTokens;
  if (inputTokens > maxInputTokens || outputTokens > maxOutputTokens) return null;
  return totalTokens;
}

function requireCleanEnvironment() {
  if (Object.keys(process.env).some(key => key.startsWith("OPENAI_"))) {
    throw new Error("Responses fixture requires an isolated environment");
  }
}

export function responsesProvider(fixture: ResponsesFixture) {
  requireCleanEnvironment();
  if (typeof fixture !== "function" || fixture === globalThis.fetch) throw new Error("HTTP fixture required");
  const provider = openaiProvider();
  const selected = provider.getModels().find(item => item.id === responsesDestination.model);
  if (!selected || selected.api !== "openai-responses") throw new Error("Missing Responses model");
  const model = { ...selected, provider: responsesDestination.provider, baseUrl };

  function prepare(
    transcript: TranscriptContext, signal: AbortSignal,
    complete: (event: Extract<AssistantMessageEvent, { type: "done" }>) => void,
    search?: SearchAttempt, image?: ImageAttempt,
  ): ReturnType<ModelCall> {
    requireCleanEnvironment();
    if (image && (search || !model.input.includes("image") || !image.fits())) return { blocked: "context" };
    const selection = image ?? search;
    const bytes = Buffer.byteLength(JSON.stringify(transcript.messages));
    const boundMicros = image || bytes <= maxInputBytes ? requestMicros : NaN;
    async function invoke() {
      let reply: AssistantMessage | undefined;
      let sent = false;
      let terminals = 0;
      const result = await readProviderResult(signal, async options => {
        requireCleanEnvironment();
        const stream = provider.streamSimple(model, transcript, {
          ...options, apiKey: "synthetic", maxTokens: maxOutputTokens,
          onPayload: selection ? payload => selection.payload(payload) : undefined,
          async onProviderStreamEvent(value, target) {
            image?.observe(value);
            if (value && typeof value === "object" && "type" in value) {
              const { type } = value;
              if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") terminals++;
            }
            await options.onProviderStreamEvent?.(value, target);
          },
          async fetch(input, init) {
            const request = new Request(input, {
              ...init, redirect: "error", headers: { "content-type": "application/json" }, signal: options.signal,
            });
            if (sent || request.url !== baseUrl + "/responses" || request.method !== "POST") {
              throw new Error("Unexpected Responses request");
            }
            if (selection) {
              selection.check(await request.clone().json());
              requireCleanEnvironment();
            }
            options.signal.throwIfAborted();
            sent = true;
            const response = await fixture(request);
            options.signal.throwIfAborted();
            selection?.received(response);
            return response;
          },
        });
        reply = await stream.result();
        return reply;
      }, search);
      const { outcome, usage } = result;
      let micros = charge(usage, terminals);
      if (selection) micros = sent ? selection.charge(result) : 0;
      if (outcome.kind === "answer" && reply && micros !== null) {
        const { api, provider, model, timestamp, usage } = reply;
        complete({
          type: "done", reason: "stop",
          message: {
            role: "assistant", api, provider, model, timestamp, usage,
            content: [{ type: "text", text: outcome.text }], stopReason: "stop",
          },
        });
      }
      return { response: outcome, micros };
    }
    return { boundMicros, invoke };
  }

  return {
    id: model.provider, name: "Synthetic Responses", getModels: () => [model],
    auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: {} }) } },
    prepare, vision: model.input.includes("image"),
  };
}
