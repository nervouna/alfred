// What a background subagent costs, and what a run's responses cost before a result reports them. The SDK reports cost per
// query and per model, not per subagent, and the usage on a subagent's streamed messages is the usage at the start of each
// response: their output_tokens are not final. A response's final usage is in the subagent's transcript, so its cost comes
// from there, priced at the rate the query's own modelUsage implies for the model. Calls the subagent's tools make on their own
// (WebFetch summaries on a small model, for one) are not in its transcript; they count for the task only.
//
// A result reports the cost of the responses its turn carried. A run that ends without a result for its last turn (a stop,
// or its task paused or ended) has responses that no result reported: its stream carried them (see ResponseLedger), and they
// are priced at the rate the last results implied for their model (unitPrices).

import fs from "node:fs";
import path from "node:path";

import type { ModelUsage, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";

import type { ModelTokens } from "../runs.ts";
import { PROVIDERS } from "./config.ts";
import type { ProviderProfile } from "./config.ts";
import type { PriceRow, ProviderPricing } from "./pricing.ts";

/**
 * Anthropic's prices relative to the input-token price: output 5×, cache writes 1.25× with the 5-minute TTL and 2× with the
 * 1-hour TTL. Cache reads are 0.1×, except on Opus 5.5 and Sonnet 5.5, where they are 0.05× (see cacheReadWeight). A model
 * with a price row in a provider profile (pricing.ts) has its own ratios instead (see weightsOf).
 */
const WEIGHTS = { input: 1, output: 5, cacheWrite: 1.25, cacheWrite1h: 2 };
/** The models whose cache reads cost half the usual weight: Opus 5.5 and Sonnet 5.5, under any id that names them (dated, with a context suffix, on a cloud provider). */
const HALF_PRICE_CACHE_READ = /(?:^|[^a-z])(?:opus|sonnet)-5-5(?!\d)/;

/** What a cache read costs relative to the input-token price on `model`: 0.05× on Opus 5.5 and Sonnet 5.5, else 0.1× (Haiku 5.5 and any model not known). */
export function cacheReadWeight(model: string): number {
  return HALF_PRICE_CACHE_READ.test(model.toLowerCase()) ? 0.05 : 0.1;
}
/** Server-side web search, per request, on Anthropic. */
const WEB_SEARCH_USD = 0.01;

/** What each class of token costs on a model relative to an input token, and what one web search costs it in USD. */
export interface Weights {
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  webSearchUsd: number;
}

/** A model's price row and its provider's prices, from any profile, matched by ID with case aside; undefined for a model without one. */
function priceRowOf(model: string): { row: PriceRow; pricing: ProviderPricing } | undefined {
  const id = model.toLowerCase();
  for (const profile of Object.values(PROVIDERS) as ProviderProfile[]) {
    const pricing = profile.pricing;
    const key = Object.keys(pricing?.models ?? {}).find((name) => name.toLowerCase() === id);
    const row = key === undefined ? undefined : pricing?.models[key];
    if (row && pricing && row.input > 0) return { row, pricing };
  }
  return undefined;
}

/**
 * The weights of `model`. A model with a row in a provider's prices (in any profile, so records from before a switch of
 * provider split the same way) takes its ratios from the row's off-peak rates and the per-search price from that profile; any
 * other model has Anthropic's.
 */
export function weightsOf(model: string): Weights {
  const priced = priceRowOf(model);
  if (!priced) return { output: WEIGHTS.output, cacheRead: cacheReadWeight(model), cacheWrite: WEIGHTS.cacheWrite, cacheWrite1h: WEIGHTS.cacheWrite1h, webSearchUsd: WEB_SEARCH_USD };
  const { row, pricing } = priced;
  return {
    output: row.output / row.input,
    cacheRead: row.cacheRead / row.input,
    cacheWrite: row.cacheWrite5m / row.input,
    cacheWrite1h: row.cacheWrite1h / row.input,
    webSearchUsd: pricing.webSearchUsd,
  };
}

/**
 * What Claude Code adds to a model's cost per server-side web search. It adds Anthropic's price on a managed row too: a
 * deepseek-flash query with one search reported its tokens at the row plus $0.01 (SDK 0.3.337, #585).
 */
const SDK_WEB_SEARCH_USD = 0.01;

/**
 * `result` with its web searches at the provider's own price: for each model the SDK priced at a provider's row (`managed`),
 * the SDK's per-search charge is taken off and the profile's put in its place, in the model's cost and in the total. Every
 * result a query of Alfred's gets goes through it before anything reads its cost. The SDK's maxBudgetUsd brake still counts
 * the SDK's own figure. Any other result is returned as it is.
 */
export function atProviderSearchPrice<T extends { total_cost_usd: number; modelUsage?: Record<string, ModelUsage> }>(result: T): T {
  let change = 0;
  const modelUsage: Record<string, ModelUsage> = {};
  for (const [model, u] of Object.entries(result.modelUsage ?? {})) {
    const priced = u.costBasis === "managed" ? priceRowOf(model) : undefined;
    const searches = priced ? whole(u.webSearchRequests) : 0;
    // Never below zero: a cost too small to hold the SDK's charge loses all of it.
    const delta = priced ? Math.max(-u.costUSD, searches * (priced.pricing.webSearchUsd - SDK_WEB_SEARCH_USD)) : 0;
    modelUsage[model] = delta !== 0 ? { ...u, costUSD: u.costUSD + delta } : u;
    change += delta;
  }
  if (change === 0) return result;
  return { ...result, total_cost_usd: Math.max(0, result.total_cost_usd + change), modelUsage };
}

const MAX_LINE_BYTES = 1024 * 1024;

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  /** Cache writes with the 5-minute TTL. */
  cacheWrite: number;
  /** Cache writes with the 1-hour TTL, and those whose TTL the usage does not give. */
  cacheWrite1h: number;
  webSearches: number;
}

function weighted(u: Omit<Usage, "webSearches">, model: string): number {
  const w = weightsOf(model);
  return u.input * WEIGHTS.input + u.output * w.output + u.cacheRead * w.cacheRead + u.cacheWrite * w.cacheWrite + u.cacheWrite1h * w.cacheWrite1h;
}

/** USD of a usage at `price` per input-token equivalent, web searches included. */
function priceUsage(u: Usage, model: string, price: number): number {
  return weighted(u, model) * price + u.webSearches * weightsOf(model).webSearchUsd;
}

/** USD per input-token equivalent of each model, from a result's modelUsage. */
export function unitPrices(modelUsage: Record<string, ModelUsage>): Record<string, number> {
  const prices: Record<string, number> = {};
  for (const [model, u] of Object.entries(modelUsage)) {
    // Every agent call caches for an hour (#125) and modelUsage does not split the cache writes by TTL, so they are weighted at the 1-hour rate.
    const tokens = weighted({ input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadInputTokens, cacheWrite: 0, cacheWrite1h: u.cacheCreationInputTokens }, model);
    if (tokens > 0) prices[model] = Math.max(0, u.costUSD - u.webSearchRequests * weightsOf(model).webSearchUsd) / tokens;
  }
  return prices;
}

/** What a model's recorded cost was spent on: USD per class of tokens, web searches apart. */
export interface CostSplit {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  webSearch: number;
}

/** What `tokens` cost in input-token equivalents on `model` (the weights above); cache writes at the 1-hour rate, as in unitPrices. */
export function weightedTokens(model: string, tokens: Pick<ModelTokens, "input" | "output" | "cacheRead" | "cacheWrite">): number {
  return weighted({ input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite: 0, cacheWrite1h: tokens.cacheWrite }, model);
}

/**
 * Splits `usd`, what `model` cost a run, over the classes of its `tokens` in proportion to their weight on that model; the web
 * searches take their fixed price first. The parts add up to `usd`. Undefined when there is cost left and no token to carry it.
 */
export function splitCost(model: string, tokens: ModelTokens, usd: number): CostSplit | undefined {
  const w = weightsOf(model);
  const webSearch = Math.min(usd, tokens.webSearches * w.webSearchUsd);
  const rest = usd - webSearch;
  const total = weightedTokens(model, tokens);
  if (total <= 0) return rest > 0 ? undefined : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch };
  const part = (weight: number) => (rest * weight) / total;
  return {
    input: part(tokens.input * WEIGHTS.input),
    output: part(tokens.output * w.output),
    cacheRead: part(tokens.cacheRead * w.cacheRead),
    cacheWrite: part(tokens.cacheWrite * w.cacheWrite1h),
    webSearch,
  };
}

/** A count of tokens in short form: 812, 34.1k, 1.2M. */
export function shortCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const units: [number, string][] = [
    [1e3, "k"],
    [1e6, "M"],
    [1e9, "B"],
  ];
  for (const [size, suffix] of units) {
    // 999,950 is "1000.0k" in one decimal: it is "1.0M".
    if (Math.round((n / size) * 10) / 10 < 1000) return `${(n / size).toFixed(1)}${suffix}`;
  }
  return `${(n / 1e9).toFixed(1)}B`;
}

/** A count as a whole non-negative number; anything else is zero. */
export const whole = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);

/** The tokens a result's modelUsage reports for one model, as a running total. */
export function tokensOf(u: ModelUsage): ModelTokens {
  return {
    input: whole(u.inputTokens),
    output: whole(u.outputTokens),
    cacheRead: whole(u.cacheReadInputTokens),
    cacheWrite: whole(u.cacheCreationInputTokens),
    webSearches: whole(u.webSearchRequests),
    ...(typeof u.thinkingTokens === "number" ? { thinking: whole(u.thinkingTokens) } : {}),
  };
}

/** What one result's modelUsage reports, by model: the cost of each and its tokens. */
export interface ModelSpend {
  modelCostUsd: Record<string, number>;
  modelTokens: Record<string, ModelTokens>;
}

/** Which price table the SDK priced each model of a result at (list, managed or unknown; unreported when the SDK left it out), for the log: "model basis, …". */
export function costBases(modelUsage: Record<string, ModelUsage> | undefined): string {
  return Object.entries(modelUsage ?? {})
    .map(([model, u]) => `${model} ${u.costBasis ?? "unreported"}`)
    .join(", ");
}

/** The cost and tokens of a modelUsage that is the whole of a call (a query that was not resumed, so its totals start at zero). */
export function modelSpend(modelUsage: Record<string, ModelUsage> | undefined): ModelSpend {
  const spend: ModelSpend = { modelCostUsd: {}, modelTokens: {} };
  for (const [model, u] of Object.entries(modelUsage ?? {})) {
    spend.modelCostUsd[model] = u.costUSD;
    spend.modelTokens[model] = tokensOf(u);
  }
  return spend;
}

/** `add` onto `total`, model by model. `thinking` is carried only when one of the two has it. */
export function addTokens(total: Map<string, ModelTokens>, add: Readonly<Record<string, ModelTokens>>): void {
  for (const [model, t] of Object.entries(add)) {
    const had = total.get(model);
    const thinking = had?.thinking === undefined && t.thinking === undefined ? undefined : (had?.thinking ?? 0) + (t.thinking ?? 0);
    total.set(model, {
      input: (had?.input ?? 0) + t.input,
      output: (had?.output ?? 0) + t.output,
      cacheRead: (had?.cacheRead ?? 0) + t.cacheRead,
      cacheWrite: (had?.cacheWrite ?? 0) + t.cacheWrite,
      webSearches: (had?.webSearches ?? 0) + t.webSearches,
      ...(thinking === undefined ? {} : { thinking }),
    });
  }
}

/** The tokens of a usage, its two cache-write lifetimes together. */
function tokensOfUsage(u: Usage): ModelTokens {
  return { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite + u.cacheWrite1h, webSearches: u.webSearches };
}

/** A response's usage as the API gives it, in a stream or a transcript. A count that is not a number is zero. */
interface ApiUsage {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_creation?: unknown;
  server_tool_use?: unknown;
}

const count = (v: unknown): number => (typeof v === "number" ? v : 0);

/**
 * A response's usage. Cache writes are split by TTL where the usage gives the split (`cache_creation`); a write without a
 * TTL counts as 1-hour, as every agent call caches for an hour (#125).
 */
function usageOf(u: ApiUsage | undefined): Usage {
  const split = (u?.cache_creation ?? {}) as Record<string, unknown>;
  const fiveMinutes = count(split.ephemeral_5m_input_tokens);
  const oneHour = count(split.ephemeral_1h_input_tokens);
  const unsplit = Math.max(0, count(u?.cache_creation_input_tokens) - fiveMinutes - oneHour);
  return {
    input: count(u?.input_tokens),
    output: count(u?.output_tokens),
    cacheRead: count(u?.cache_read_input_tokens),
    cacheWrite: fiveMinutes,
    cacheWrite1h: oneHour + unsplit,
    webSearches: count((u?.server_tool_use as Record<string, unknown> | null | undefined)?.web_search_requests),
  };
}

/** A subagent's transcript in the session's directory under `projectDir`. */
export function subagentTranscript(projectDir: string, sessionId: string, agentId: string): string {
  return path.join(projectDir, sessionId, "subagents", `agent-${agentId}.jsonl`);
}

/** The usage of a subagent's responses, read from its transcript as it grows. */
export class TranscriptUsage {
  private readonly file: string;
  private offset = 0;
  /** By response id: a response's content blocks are lines of their own, and the last one carries its final usage. */
  private readonly responses = new Map<string, { model: string; usage: Usage }>();

  constructor(file: string) {
    this.file = file;
  }

  /** Reads the lines appended since the last call. A missing file is a transcript not written yet. */
  read(): void {
    let fd: number;
    try {
      fd = fs.openSync(this.file, "r");
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= this.offset) return;
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      // Only whole lines: the last one may still be being written.
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) return;
      this.offset += end + 1;
      for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
        if (line.length <= MAX_LINE_BYTES && line.includes('"usage"')) this.take(line);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private take(line: string): void {
    let entry: { type?: unknown; message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> } };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const m = entry.message;
    if (entry.type !== "assistant" || typeof m?.id !== "string" || typeof m.model !== "string" || !m.usage) return;
    this.responses.set(m.id, { model: m.model, usage: usageOf(m.usage) });
  }

  /** USD at `prices` (per input-token equivalent, by model); undefined while a model it used has no price. */
  cost(prices: Readonly<Record<string, number>>): number | undefined {
    let usd = 0;
    for (const { model, usage } of this.responses.values()) {
      // Claude Code's own placeholder replies (model "<synthetic>") cost nothing.
      if (model.startsWith("<")) continue;
      const price = prices[model];
      if (price === undefined) return undefined;
      usd += priceUsage(usage, model, price);
    }
    return usd;
  }

  /** The tokens of the responses read so far, by model; Claude Code's placeholder replies are left out, a model without a price is not. */
  tokens(): Record<string, ModelTokens> {
    const total = new Map<string, ModelTokens>();
    for (const { model, usage } of this.responses.values()) {
      if (model.startsWith("<")) continue;
      addTokens(total, { [model]: tokensOfUsage(usage) });
    }
    return Object.fromEntries(total);
  }
}

/**
 * The responses a run's stream carried that no result has reported. A response opens with message_start, which gives its id,
 * its model and its input and cache counts; its message_delta gives the output tokens and web searches it ended with, which
 * replace the start's. A result settles the responses before it, since its cost covers the turn they belong to. A stream is
 * told apart by its parent (a subagent's responses carry its Agent call's id), so streams that interleave do not mix.
 */
export class ResponseLedger {
  private readonly responses = new Map<string, { model: string; usage: Usage; complete: boolean }>();
  /** The response each stream is in the middle of, by parent ("" for the main agent). */
  private readonly open = new Map<string, string>();

  /** Takes one of the run's messages; anything but a stream event changes nothing. */
  observe(m: SDKPartialAssistantMessage): void {
    const stream = m.parent_tool_use_id ?? "";
    const { event } = m;
    if (event.type === "message_start") {
      this.responses.set(event.message.id, { model: event.message.model, usage: usageOf(event.message.usage), complete: false });
      this.open.set(stream, event.message.id);
    } else if (event.type === "message_delta") {
      const response = this.responses.get(this.open.get(stream) ?? "");
      if (!response) return;
      // A stream event never throws here: a message without its usage counts nothing.
      response.usage.output = count(event.usage?.output_tokens);
      // Input and cache counts are cumulative where a delta carries them: the openai translator gives them only here, with
      // zeros at the start, so each takes the larger of the two and a delta without them keeps the start's.
      const end = usageOf(event.usage as ApiUsage | undefined);
      response.usage.input = Math.max(response.usage.input, end.input);
      response.usage.cacheRead = Math.max(response.usage.cacheRead, end.cacheRead);
      response.usage.cacheWrite = Math.max(response.usage.cacheWrite, end.cacheWrite);
      response.usage.cacheWrite1h = Math.max(response.usage.cacheWrite1h, end.cacheWrite1h);
      const tools = event.usage?.server_tool_use;
      if (tools) response.usage.webSearches = count(tools.web_search_requests);
    } else if (event.type === "message_stop") {
      // A response whose message_stop arrived is in the total the session goes on from; a cut one is not.
      const response = this.responses.get(this.open.get(stream) ?? "");
      if (response) response.complete = true;
      this.open.delete(stream);
    }
  }

  /** A result arrived: the responses carried so far are reported by it. */
  settle(): void {
    this.responses.clear();
  }

  /**
   * What the unreported responses cost at `prices` (see unitPrices), in total and by model, and their tokens by model. A model with no price adds no cost
   * and is listed in `unpriced`; its tokens count. Claude Code's placeholder replies (model "<synthetic>") cost nothing, as in TranscriptUsage.
   * `complete` is the part of the same figures that comes from the responses that ended (see `observe`).
   */
  estimate(prices: Readonly<Record<string, number>>): {
    usd: number;
    byModel: Record<string, number>;
    tokens: Record<string, ModelTokens>;
    unpriced: string[];
    complete: { usd: number; byModel: Record<string, number>; tokens: Record<string, ModelTokens> };
  } {
    let usd = 0;
    const byModel: Record<string, number> = {};
    const tokens = new Map<string, ModelTokens>();
    let doneUsd = 0;
    const doneByModel: Record<string, number> = {};
    const doneTokens = new Map<string, ModelTokens>();
    const unpriced = new Set<string>();
    for (const { model, usage, complete } of this.responses.values()) {
      // A response without a model cannot be priced; it is skipped rather than failing the run's cleanup.
      if (!model || model.startsWith("<")) continue;
      // Tokens are counted whether or not the model has a price.
      addTokens(tokens, { [model]: tokensOfUsage(usage) });
      if (complete) addTokens(doneTokens, { [model]: tokensOfUsage(usage) });
      const price = prices[model];
      if (price === undefined) {
        unpriced.add(model);
        continue;
      }
      const spent = priceUsage(usage, model, price);
      usd += spent;
      byModel[model] = (byModel[model] ?? 0) + spent;
      if (complete) {
        doneUsd += spent;
        doneByModel[model] = (doneByModel[model] ?? 0) + spent;
      }
    }
    return { usd, byModel, tokens: Object.fromEntries(tokens), unpriced: [...unpriced], complete: { usd: doneUsd, byModel: doneByModel, tokens: Object.fromEntries(doneTokens) } };
  }
}
