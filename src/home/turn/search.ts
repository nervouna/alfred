import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { unsafeCharacter } from "../../agent/external-confirm.ts";
import { looksLikeSecret } from "../../agent/memory.ts";
import type { Assignment, Choice, ModelRequest } from "../models/index.ts";
import type { ProviderResult, ResponseSearch } from "../providers/index.ts";
import type { AttachmentMessage } from "./attachment.ts";
import { maxMicros, responsesDestination } from "./runtime.ts";

const fee = 1024;
const outputLimit = 1024;
const inputLimit = maxMicros - fee - outputLimit;
export const searchChoice = { ...responsesDestination, disclose: ["text"] } as const;

export function safe(text: string) {
  return !unsafeCharacter(text) && !looksLikeSecret(text) && !/\bBearer\s/i.test(text);
}

export const question = z.string().min(1).max(256).regex(/^[A-Za-z0-9\p{Script=Han}][A-Za-z0-9\p{Script=Han} ,，'-]*[?？]?$/u).refine(safe);
export const domain = z.string().regex(/^(?!xn--)[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\.example$/);
export const title = z.string().max(96).regex(/^[A-Za-z0-9\p{Script=Han}]+(?:[ -][A-Za-z0-9\p{Script=Han}]+)*$/u).refine(safe);
const url = z.string().max(200).refine(safe);

export function pageReference(value: string) {
  const parts = /^https:\/\/([^/]+)\/([a-z0-9]+(?:[-/][a-z0-9]+)*)$/.exec(value);
  return url.safeParse(value).success && !!parts && domain.safeParse(parts[1]).success;
}

export function citedAnswer(text: string, title: string, url: string) {
  const suffix = "\n" + title + " " + url;
  const body = text.slice(0, -suffix.length);
  return text.length <= 512 && text.endsWith(suffix) &&
    /^[A-Za-z0-9\p{Script=Han}][A-Za-z0-9\p{Script=Han} ,，'-]*[.!?。！？]$/u.test(body) && safe(text);
}

const approved = z.strictObject({
  clientId: z.string().min(1).refine(safe),
  text: question,
  query: question,
  domains: z.tuple([domain]),
  sources: z.tuple([z.strictObject({ title, url })]),
}).refine(({ text, query, domains, sources }) => {
  const prefix = "https://" + domains[0] + "/";
  const page = sources[0].url;
  return text === query && page.startsWith(prefix) && pageReference(page);
});

const message = z.strictObject({
  type: z.literal("message.send").optional(),
  input: z.literal("text").optional(),
  clientId: z.string(),
  text: z.string(),
  files: z.undefined().optional(),
});

export function textMessage(input: AttachmentMessage) {
  return message.safeParse(input).success;
}

export interface SearchHost {
  approved: {
    clientId: string;
    text: string;
    query: string;
    domains: readonly string[];
    sources: readonly { title: string; url: string }[];
  };
  current(): unknown;
  review(answer: string): boolean;
}

export function captureSearch(host: SearchHost): SearchHost {
  return {
    approved: structuredClone(host.approved),
    current: () => host.current(),
    review: text => host.review(text),
  };
}

export function selectSearch(
  host: SearchHost, assignment: Assignment, intent: AttachmentMessage, deviceId: string, choice: Choice,
  current: () => boolean,
) {
  const { turn: runId, ...scope } = assignment;
  const grant = approved.parse(host.approved);
  const selected = { ...scope, runId, actor: "main", deviceId, ...grant, ...responsesDestination };
  const { query, domains: [domain], sources: [{ title, url }] } = grant;
  function authorized() {
    return isDeepStrictEqual(host.current(), selected) && current();
  }
  if (intent.clientId !== grant.clientId || intent.text !== query || intent.files || !isDeepStrictEqual(choice, searchChoice) ||
      !isDeepStrictEqual(scope, { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary" }) || !authorized()) {
    throw new Error("Search unavailable");
  }
  function matches(request: ModelRequest) {
    const fact = { kind: "text", ref: "request." + runId, speaker: "owner", text: query };
    return isDeepStrictEqual(request, { ...responsesDestination, facts: [fact] });
  }
  function reviewed(text: string) {
    return authorized() && host.review(text) === true && authorized();
  }
  return Object.freeze({ query, domain, title, url, authorized, matches, reviewed });
}

export type SelectedSearch = ReturnType<typeof selectSearch>;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const citation = z.strictObject({
  type: z.literal("url_citation"), title, url,
  start_index: z.int().nonnegative(), end_index: z.int().positive(),
});
const answer = z.strictObject({
  type: z.literal("output_text"), text: z.string().max(512), annotations: z.tuple([citation]),
}).refine(({ text, annotations: [reference] }) => {
  const { title, url } = reference;
  return reference.end_index === text.length && reference.start_index === text.length - url.length &&
    citedAnswer(text, title, url);
});
const refusal = z.strictObject({ type: z.literal("refusal"), refusal: z.string().min(1).max(512) });
const final = z.strictObject({
  type: z.literal("message"), id, role: z.literal("assistant"), status: z.literal("completed"), phase: z.literal("final_answer"),
  content: z.tuple([z.union([answer, refusal])]),
});
const call = z.strictObject({
  type: z.literal("web_search_call"), id, status: z.literal("completed"),
  action: z.strictObject({
    type: z.literal("search"), queries: z.tuple([question]),
    sources: z.tuple([z.strictObject({ type: z.literal("url"), url })]),
  }),
});
const terminal = z.strictObject({
  type: z.literal("response.completed"), sequence_number: z.int(),
  response: z.strictObject({
    id, model: z.literal(responsesDestination.model), status: z.literal("completed"),
    metadata: z.strictObject({ operation: z.uuid() }),
    output: z.union([z.tuple([call, final]), z.tuple([final])]),
    usage: z.strictObject({ input_tokens: z.int().positive(), output_tokens: z.int().positive(), total_tokens: z.int().positive() }),
  }),
});

function receipt(events: Record<string, unknown>[], operation: string, selection: SelectedSearch) {
  const last = terminal.safeParse(events.at(-1)).data;
  if (!last || last.response.metadata.operation !== operation) return;
  const { id, model, metadata, output } = last.response;
  const message = output.length === 2 ? output[1] : output[0];
  const [content] = message.content;
  if (output.length === 1 && content.type !== "refusal") return;
  if (content.type === "output_text") {
    const [reference] = content.annotations;
    if (reference.url !== selection.url || reference.title !== selection.title) return;
  }
  const start = { id, model, metadata, status: "in_progress", output: [] };
  if (!isDeepStrictEqual(events[0], { type: "response.created", response: start, sequence_number: 0 })) return;
  let index = 1;
  if (output.length === 2) {
    const [search] = output;
    if (search.id === message.id || search.id === id) return;
    if (search.action.queries[0] !== selection.query || search.action.sources[0].url !== selection.url) return;
    const completed = { type: "response.web_search_call.completed", item_id: search.id, output_index: 0, sequence_number: index };
    if (!isDeepStrictEqual(events[index], completed)) return;
    index++;
  }
  for (const [output_index, item] of output.entries()) {
    const done = { type: "response.output_item.done", item, output_index, sequence_number: index };
    if (!isDeepStrictEqual(events[index], done)) return;
    index++;
  }
  if (message.id === id || last.sequence_number !== index || events.length !== index + 1) return;
  return { content, searches: output.length - 1 };
}

function amount(value: unknown) {
  if (typeof value !== "number" || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(value));
}

function object(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export class SearchAttempt implements ResponseSearch {
  readonly #selection: SelectedSearch;
  readonly #operation: string;
  readonly #events: Record<string, unknown>[] = [];
  #tokens = 0;
  #searches = 0;
  #completed = 0;
  #items = 0;

  constructor(selection: SelectedSearch, operation: string) {
    this.#selection = selection;
    this.#operation = operation;
  }

  #payload() {
    const { query, domain } = this.#selection;
    return {
      model: responsesDestination.model, store: false, stream: true, max_output_tokens: outputLimit,
      input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
      metadata: { operation: this.#operation },
      tools: [{ type: "web_search", external_web_access: false, filters: { allowed_domains: [domain] } }],
      tool_choice: "required", max_tool_calls: 1, parallel_tool_calls: false, include: ["web_search_call.action.sources"],
    };
  }

  payload(raw: unknown) {
    const expected = this.#payload();
    const actual = object(raw);
    if (actual.model !== expected.model || !isDeepStrictEqual(actual.input, expected.input) ||
        Buffer.byteLength(JSON.stringify(expected)) > inputLimit || !this.#selection.authorized()) {
      throw new Error("Unexpected search request");
    }
    return expected;
  }

  check(body: unknown) {
    if (!isDeepStrictEqual(body, this.#payload()) || !this.#selection.authorized()) {
      throw new Error("Search unavailable");
    }
  }

  received(response: Response) {
    if (response.redirected || response.url || response.status !== 200 || !this.#selection.authorized()) {
      throw new Error("Search response unavailable");
    }
  }

  observe(event: Record<string, unknown>) {
    if (this.#events.length < 6) this.#events.push(event);
    if (event.type === "response.web_search_call.completed") this.#completed++;
    if (event.type === "response.output_item.done" && object(event.item).type === "web_search_call") this.#items++;
    const { usage, output } = object(event.response);
    if (Array.isArray(output)) {
      const calls = output.filter(item => object(item).type === "web_search_call").length;
      this.#searches = Math.max(this.#searches, calls);
    }
    const { total_tokens, input_tokens, output_tokens } = object(usage);
    this.#tokens = Math.max(this.#tokens, amount(total_tokens), amount(input_tokens) + amount(output_tokens));
  }

  verified(text: string) {
    const proof = receipt(this.#events, this.#operation, this.#selection);
    return proof?.content.type === "output_text" && proof.content.text === text && this.#selection.authorized();
  }

  charge({ outcome, usage }: ProviderResult) {
    const calls = Math.max(this.#searches, this.#completed, this.#items);
    const observed = Math.min(Number.MAX_SAFE_INTEGER, this.#tokens + calls * fee);
    if (observed > maxMicros) return observed;
    const proof = receipt(this.#events, this.#operation, this.#selection);
    if (!proof || !usage?.consistent || usage.costUsd === null || usage.inputTokens === null ||
        usage.outputTokens === null || usage.totalTokens === null || usage.inputTokens > inputLimit ||
        usage.outputTokens > outputLimit || calls !== proof.searches) return null;
    const expected = proof.content.type === "refusal" ? "refusal" : "answer";
    if (outcome.kind !== expected) return null;
    return usage.totalTokens + calls * fee;
  }
}
