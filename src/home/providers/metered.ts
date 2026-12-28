import { isDeepStrictEqual } from "node:util";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai/utils/transcript";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import type { Budget, BudgetAttempt } from "../budget/index.ts";
import type { Assignment, AuthorizedFact, ModelPolicy, ModelRequest } from "../models/index.ts";
import { readProviderResult, type ProviderResult } from "./index.ts";

const destination = { provider: "synthetic-responses", model: "gpt-6-luna" };
const baseUrl = "https://responses.invalid";
const microsPerToken = 1;
const readingLimits = { maxInputTokens: 256 * 1024, maxOutputTokens: 8192 };
const bounds = {
  ideas: { maxInputTokens: 8192, maxOutputTokens: 1024 },
  friction: readingLimits,
  memory: readingLimits,
};

export interface Simulation {
  runId: string;
  policy: ModelPolicy;
  budget: Budget;
  now(): number;
  signal: AbortSignal;
  fixture: { requests: Request[]; response: Response };
}

interface StructuredInput {
  purpose: keyof typeof bounds;
  assignment: Assignment;
  facts: readonly AuthorizedFact[];
  systemPrompt: string;
  schema: object;
  content(request: ModelRequest): string | undefined;
  current?(attemptId?: string): boolean;
}

function isolated() {
  return !Object.keys(process.env).some(key => key.startsWith("OPENAI_"));
}

function charge(usage: ProviderResult["usage"], terminals: number, limits: typeof bounds.ideas) {
  const { maxInputTokens, maxOutputTokens } = limits;
  if (terminals !== 1 || !usage?.consistent || usage.costUsd === null) return null;
  const { inputTokens, outputTokens, totalTokens } = usage;
  if (inputTokens === null || outputTokens === null || totalTokens === null) return null;
  const actual = totalTokens * microsPerToken;
  if (actual > (maxInputTokens + maxOutputTokens) * microsPerToken) return actual;
  if (Math.round(usage.costUsd * 1_000_000) !== actual) return null;
  if (inputTokens > maxInputTokens || outputTokens > maxOutputTokens) return null;
  return actual;
}

interface CompletedMessage {
  item: object;
  index: unknown;
}

function singleResult(event: object, expected?: CompletedMessage) {
  if (!("response" in event)) return false;
  const response = event.response;
  if (!response || typeof response !== "object" || !("output" in response) || !Array.isArray(response.output)) return false;
  if (expected) {
    const { index, item } = expected;
    if (typeof index !== "number" || !Number.isInteger(index) || !isDeepStrictEqual(response.output[index], item)) return false;
    if (Buffer.byteLength(JSON.stringify(response.output)) > bounds.memory.maxOutputTokens) return false;
  }
  const messages = response.output.filter(item => item?.type === "message");
  return messages.length === 1 && messages[0].content?.length === 1;
}

export async function meteredResponse(simulation: Simulation, input: StructuredInput) {
  const { runId, policy, budget, now, signal, fixture } = simulation;
  const { purpose, assignment, facts, systemPrompt, schema, current = () => true } = input;
  if (assignment.principal !== "synthetic" || assignment.role !== "specialist" || assignment.bot !== purpose || assignment.turn !== runId) return;
  if (!isolated() || signal.aborted || !(fixture?.response instanceof Response) || fixture.response.bodyUsed) return;
  if (!Array.isArray(fixture.requests) || fixture.requests.length !== 0) return;
  const { requests, response } = fixture;
  if (budget.report(assignment.principal, runId).runCapMicros !== null) return;
  const selected = openaiProvider().getModels().find(model => model.id === destination.model);
  if (!selected || selected.api !== "openai-responses") return;
  const cost = { input: microsPerToken, output: microsPerToken, cacheRead: microsPerToken, cacheWrite: microsPerToken };
  const model = { ...selected, provider: destination.provider, baseUrl, cost };
  const limits = bounds[purpose];
  const { maxInputTokens, maxOutputTokens } = limits;
  const maxMicros = (maxInputTokens + maxOutputTokens) * microsPerToken;
  const format = { type: "json_schema", name: purpose, strict: true, schema };

  async function send(transcript: TranscriptContext, attempt: BudgetAttempt, content: string) {
    let dispatched = false;
    let sent = false;
    let encoded: string | undefined;
    let terminals = 0;
    let single = false;
    let messages = 0;
    let completed: CompletedMessage | undefined;
    let added: { index: number; id: string } | undefined;
    let consistent = true;

    function trackItem(event: object, done: boolean) {
      const item = "item" in event ? event.item : undefined;
      if (!item || typeof item !== "object" || !("type" in item)) {
        if (purpose === "memory") consistent = false;
        return;
      }
      if (item.type !== "message") return;
      if (done) messages++;
      if (purpose !== "memory") return;

      const index = "output_index" in event ? event.output_index : undefined;
      const id = "id" in item ? item.id : undefined;
      if (done) {
        completed = { item, index };
        if (added && (added.index !== index || added.id !== id)) consistent = false;
        return;
      }
      if (added || completed || typeof index !== "number" || !Number.isInteger(index) || index < 0
        || typeof id !== "string" || !id || !("role" in item) || item.role !== "assistant"
        || !("status" in item) || item.status !== "in_progress") {
        consistent = false;
        return;
      }
      added = { index, id };
    }

    const { outcome, usage } = await readProviderResult(signal, async options => {
      if (!isolated()) throw new Error("Configured provider");
      return stream(model, transcript, {
        ...options, apiKey: "synthetic-key", maxTokens: maxOutputTokens,
        onPayload(payload) {
          const expected = [
            { role: "developer", content: systemPrompt },
            { role: "user", content: [{ type: "input_text", text: content }] },
          ];
          if (!payload || typeof payload !== "object" || !("input" in payload) || !isDeepStrictEqual(payload.input, expected)) {
            throw new Error("Invalid request");
          }
          const body = { ...payload, text: { format } };
          encoded = JSON.stringify(body);
          if (Buffer.byteLength(encoded) > maxInputTokens) throw new Error("Oversized request");
          if (purpose === "memory" && !current(attempt.attemptId)) throw new Error("Stale request");
          if (dispatched || signal.aborted || !isolated() || !budget.dispatch(attempt)) throw new Error("Dispatch denied");
          dispatched = true;
          if (signal.aborted || !isolated()) throw new Error("Dispatch interrupted");
          return body;
        },
        async onProviderStreamEvent(event, target) {
          if (event && typeof event === "object" && "type" in event) {
            const { type } = event;
            const done = type === "response.output_item.done";
            if (done || (purpose === "memory" && type === "response.output_item.added")) trackItem(event, done);
            if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") terminals++;
            if (type === "response.completed") single = singleResult(event, completed);
          }
          await options.onProviderStreamEvent?.(event, target);
        },
        async fetch(input, init) {
          const request = new Request(input, {
            ...init, signal: options.signal, redirect: "error", headers: { "content-type": "application/json" },
          });
          if (init?.body !== encoded || !current() || fixture.requests !== requests || fixture.response !== response
            || requests.length || response.bodyUsed) {
            throw new Error("Stale request");
          }
          const active = policy.inspect(assignment);
          const receipt = budget.inspect(attempt.ownerId, attempt.attemptId);
          if (!dispatched || sent || active?.status !== "running" || active.id !== attempt.attemptId || receipt?.status !== "dispatched") {
            throw new Error("Inactive attempt");
          }
          if (!isolated() || request.method !== "POST" || request.url !== baseUrl + "/responses") {
            throw new Error("Unexpected request");
          }
          options.signal.throwIfAborted();
          sent = true;
          requests.push(request);
          return response;
        },
      }).result();
    });
    if (!dispatched) {
      budget.release(attempt);
      return { kind: "transport" } as const;
    }
    const status = budget.settle(attempt, sent ? charge(usage, terminals, limits) : 0);
    if (purpose !== "ideas" && messages !== 1) return { kind: "transport" } as const;
    if (!sent || status !== "settled" || !consistent || !single || outcome.kind !== "answer") return { kind: "transport" } as const;
    return outcome;
  }

  const result = await policy.attempt(assignment, facts, {
    ...destination, capabilities: ["text"],
    async invoke(request, attemptId) {
      const content = input.content(request);
      if (content === undefined) return { kind: "transport" };
      const transcript = normalizeContext({ systemPrompt, messages: [{ role: "user", content, timestamp: now() }] });
      if (Buffer.byteLength(JSON.stringify([transcript, format])) > maxInputTokens) return { kind: "transport" };
      const attempt = {
        ownerId: assignment.principal, runId: assignment.turn, attemptId, model: request.model, purpose,
        maxMicros, runCapMicros: maxMicros,
      };
      if (signal.aborted || !isolated() || !budget.reserve(attempt)) return { kind: "transport" };
      return send(transcript, attempt, content);
    },
  });
  if (!signal.aborted) return result.answer;
}
