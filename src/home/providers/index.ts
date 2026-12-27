import type { AssistantMessage, StreamOptions } from "@earendil-works/pi-ai";
import type { Outcome } from "../models/index.ts";

type AttemptOptions = Pick<StreamOptions,
  "onProviderStreamEvent" | "onResponse" | "maxRetries" | "cacheRetention" | "disableContinuation" | "transport"
> & { signal: AbortSignal };

type Counts = {
  consistent: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
};

export interface ProviderResult {
  outcome: Exclude<Outcome, { kind: "transport" }> | { kind: "transport"; reason: "cancelled" | "incomplete" | "failed" };
  usage: (Counts & { costUsd: number | null; costFromProvider: boolean }) | null;
}

export interface ResponseSearch {
  observe(event: Record<string, unknown>): void;
  verified(answer: string): boolean;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function counts(value: unknown): Counts | null {
  const raw = record(value);
  const details = record(raw.input_tokens_details ?? raw.prompt_tokens_details);
  const inputTokens = count(raw.input_tokens ?? raw.prompt_tokens);
  const outputTokens = count(raw.output_tokens ?? raw.completion_tokens);
  const totalTokens = count(raw.total_tokens);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  const breakdown = record(raw.output_tokens_details ?? raw.completion_tokens_details);
  const reasoning = breakdown.reasoning_tokens ?? raw.reasoning_tokens;
  const reasoningTokens = count(reasoning);
  const read = details.cached_tokens === undefined ? raw.prompt_cache_hit_tokens : details.cached_tokens;
  const write = details.cache_write_tokens;
  const cacheRead = count(read);
  const cacheWrite = count(write);
  const consistent = inputTokens !== null && outputTokens !== null && inputTokens + outputTokens === totalTokens
    && (reasoning === undefined || (reasoningTokens !== null && reasoningTokens <= outputTokens))
    && (read === undefined || cacheRead !== null) && (write === undefined || cacheWrite !== null)
    && (cacheRead ?? 0) + (cacheWrite ?? 0) <= inputTokens
    && (raw.prompt_cache_miss_tokens === undefined || raw.prompt_cache_miss_tokens === inputTokens - (cacheRead ?? 0));
  return { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite, consistent };
}

function evidence(reported: Counts | null, reply?: AssistantMessage): ProviderResult["usage"] {
  if (!reported) return null;
  const usage = reply?.usage;
  if (reported.consistent && usage && usage.totalTokens === reported.totalTokens
    && usage.cacheRead === (reported.cacheRead ?? 0) && usage.cacheWrite === (reported.cacheWrite ?? 0)
    && usage.input + usage.cacheRead + usage.cacheWrite === reported.inputTokens && usage.output === reported.outputTokens
    && Number.isFinite(usage.cost.total) && usage.cost.total >= 0
    && (usage.cost.total > 0 || usage.totalTokens === 0 || usage.cost.totalFromProvider)) {
    return { ...reported, costUsd: usage.cost.total, costFromProvider: usage.cost.totalFromProvider === true };
  }
  return { ...reported, costUsd: null, costFromProvider: false };
}

type Phase = "commentary" | "final_answer";

function finalText(output: unknown, phases: ReadonlyMap<number, Phase>, search?: ResponseSearch) {
  if (!Array.isArray(output)) return null;
  let full = "";
  let answer = "";
  let sawFinal = false;
  for (const [index, entry] of output.entries()) {
    const item = record(entry);
    if (item.type === "reasoning") continue;
    if (search && index === 0 && item.type === "web_search_call") continue;
    if (item.type !== "message" || item.role !== "assistant" || item.status !== "completed" || !Array.isArray(item.content)) {
      return null;
    }
    if (phases.size > 0) {
      if (sawFinal || item.phase == null || item.phase !== phases.get(index)) return null;
      sawFinal = item.phase === "final_answer";
    }
    for (const content of item.content) {
      const part = record(content);
      if (part.type !== "output_text" || typeof part.text !== "string") return null;
      full += part.text;
      if (item.phase !== "commentary") answer += part.text;
    }
  }
  return { full, answer };
}

export async function readProviderResult(
  parent: AbortSignal,
  complete: (options: AttemptOptions) => Promise<AssistantMessage>,
  search?: ResponseSearch,
): Promise<ProviderResult> {
  const signal = AbortSignal.any([parent]);
  let refused = false;
  let incomplete = false;
  let completed = false;
  const phases = new Map<number, Phase>();
  let finalAnswer: ReturnType<typeof finalText> | undefined;
  let failed = false;
  let timeout = false;
  let reported: Counts | null = null;
  let chatFinished = false;

  function inspectItem(value: unknown, index: unknown) {
    const item = record(value);
    if (item.type === "reasoning") return;
    if (search && index === 0 && item.type === "web_search_call") return;
    if (item.type !== "message" || item.status === "failed" || item.status === "cancelled") failed = true;
    if (item.status === "incomplete") incomplete = true;
    if (item.phase != null) {
      if (typeof index === "number" && (item.phase === "commentary" || item.phase === "final_answer")) {
        if (phases.has(index) && phases.get(index) !== item.phase) failed = true;
        phases.set(index, item.phase);
      } else {
        failed = true;
      }
    }
    if (Array.isArray(item.content)) refused ||= item.content.some(part => record(part).type === "refusal");
  }

  function responses(event: Record<string, unknown>) {
    search?.observe(event);
    if (completed) failed = true;
    refused ||= event.type === "response.refusal.delta" || event.type === "response.refusal.done"
      || record(event.part).type === "refusal";
    if (event.item) inspectItem(event.item, event.output_index);
    if (!event.response) return;
    const response = record(event.response);
    if ((event.type === "response.completed" && response.status === "completed")
      || (event.type === "response.incomplete" && response.status === "incomplete")
      || (event.type === "response.failed" && response.status === "failed")) {
      reported = counts(response.usage);
    }
    if (Array.isArray(response.output)) response.output.forEach(inspectItem);
    refused ||= record(response.incomplete_details).reason === "content_filter";
    incomplete ||= event.type === "response.incomplete" || response.status === "incomplete";
    failed ||= event.type === "response.failed" || response.status === "failed" || response.error != null;
    if (event.type === "response.completed") {
      failed ||= response.status !== "completed" || response.incomplete_details != null;
      completed = true;
      finalAnswer = finalText(response.output, phases, search);
    }
  }

  function chat(event: Record<string, unknown>) {
    if (!Array.isArray(event.choices)) {
      failed = true;
      return;
    }
    if (chatFinished && event.choices.length === 0 && event.usage != null && reported === null) {
      reported = counts(event.usage);
      chatFinished = false;
      return;
    }
    failed ||= completed || event.choices.length !== 1;
    const finish = record(event.choices[0]).finish_reason;
    chatFinished = event.choices.length === 1 && typeof finish === "string" && finish.length > 0;
    reported = chatFinished ? counts(event.usage) : null;
    for (const value of event.choices) {
      const choice = record(value);
      const reason = choice.finish_reason;
      const delta = record(choice.delta);
      refused ||= reason === "content_filter" || reason === "refusal" || delta.refusal != null;
      incomplete ||= reason === "length";
      failed ||= reason != null && reason !== "stop";
      completed ||= reason === "stop";
    }
  }

  let reply: AssistantMessage | undefined;
  try {
    signal.throwIfAborted();
    reply = await complete({
      signal, maxRetries: 0, cacheRetention: "none", disableContinuation: true, transport: "sse",
      onResponse({ status }) {
        timeout ||= status === 408 || status === 504;
        failed ||= status < 200 || status >= 300;
      },
      onProviderStreamEvent(value, model) {
        const event = record(value);
        failed ||= event.type === "error" || event.error != null;
        if (model.api === "openai-responses") responses(event);
        else if (model.api === "openai-completions") chat(event);
        else failed = true;
      },
    });
  } catch (error) {
    timeout ||= error instanceof DOMException && error.name === "TimeoutError";
    failed = true;
  }
  const usage = evidence(reported, reply);
  if (refused) return { outcome: { kind: "refusal", text: "Provider refused the request." }, usage };
  if (timeout || (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError")) {
    return { outcome: { kind: "timeout" }, usage };
  }
  if (signal.aborted || reply?.stopReason === "aborted") {
    return { outcome: { kind: "transport", reason: "cancelled" }, usage };
  }
  if (incomplete || reply?.stopReason === "length") {
    return { outcome: { kind: "transport", reason: "incomplete" }, usage };
  }
  if (completed && !failed && reply?.stopReason === "stop" && !reply.content.some(block => block.type === "toolCall")) {
    const full = reply.content.filter(block => block.type === "text").map(block => block.text).join("");
    if (finalAnswer === undefined || finalAnswer?.full === full) {
      const text = finalAnswer?.answer ?? full;
      if (text.trim() && (!search || search.verified(text))) return { outcome: { kind: "answer", text }, usage };
    }
  }
  return { outcome: { kind: "transport", reason: "failed" }, usage };
}
