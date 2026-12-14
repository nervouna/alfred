import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";

import { ResponseLedger, TranscriptUsage, addTokens, atProviderSearchPrice, cacheReadWeight, modelSpend, splitCost, subagentTranscript, unitPrices, weightsOf } from "./cost.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "alfred-cost-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function line(id: string, model: string, usage: Record<string, unknown>, type = "assistant"): string {
  return JSON.stringify({ type, message: { id, model, usage } });
}

function modelUsage(costUSD: number, t: { input: number; output: number; cacheRead: number; cacheWrite: number; webSearches?: number }) {
  return {
    inputTokens: t.input,
    outputTokens: t.output,
    cacheReadInputTokens: t.cacheRead,
    cacheCreationInputTokens: t.cacheWrite,
    webSearchRequests: t.webSearches ?? 0,
    costUSD,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
  };
}

test("unit prices follow from modelUsage at Anthropic's price ratios, web searches aside", () => {
  // A production query's Sonnet usage, all of it from two subagents, and the cost the SDK reported for it.
  // Its cache writes are weighted 2× (1-hour), so the price is the cost over 44 + 5×39,902 + 0.1×607,136 + 2×133,596 tokens.
  const sonnet = modelUsage(0.8545252, { input: 44, output: 39_902, cacheRead: 607_136, cacheWrite: 133_596 });
  assert.ok(Math.abs((unitPrices({ sonnet }).sonnet ?? 0) - 0.8545252 / 527_459.6) < 1e-12);
  const searching = modelUsage(0.0015 + 0.03, { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, webSearches: 3 });
  assert.ok(Math.abs((unitPrices({ haiku: searching }).haiku ?? 0) - 1e-6) < 1e-12);
  assert.deepEqual(unitPrices({ empty: modelUsage(0, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) }), {});
});

test("a cache write costs 2× the input price, so a result's unit price is the input price and reproduces its cost", () => {
  // Every agent call caches for an hour (#125), and modelUsage does not split the writes by TTL: 1000 writes at 2× $1 per million.
  const writes = modelUsage(0.002, { input: 0, output: 0, cacheRead: 0, cacheWrite: 1000 });
  assert.ok(Math.abs((unitPrices({ sonnet: writes }).sonnet ?? 0) - 1e-6) < 1e-12);

  // The same writes as a stream carries them, with no TTL in the usage: the estimate at that price is the result's cost.
  const ledger = new ResponseLedger();
  ledger.observe(stream({ type: "message_start", message: { id: "w1", model: "sonnet", usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1000 } } }));
  ledger.observe(stream({ type: "message_stop" }));
  assert.ok(Math.abs(ledger.estimate({ sonnet: 1e-6 }).usd - 0.002) < 1e-12);

  // A mixed usage: input 1000, output 500, reads 2000, writes 1000 is 1000 + 5×500 + 0.1×2000 + 2×1000 = 5700 tokens, for $0.0057.
  const mixed = modelUsage(0.0057, { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 1000 });
  const prices = unitPrices({ sonnet: mixed });
  assert.ok(Math.abs((prices.sonnet ?? 0) - 1e-6) < 1e-12);
  const replay = new ResponseLedger();
  replay.observe(stream({ type: "message_start", message: { id: "w2", model: "sonnet", usage: { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 2000, cache_creation_input_tokens: 1000 } } }));
  replay.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 500 } }));
  replay.observe(stream({ type: "message_stop" }));
  assert.ok(Math.abs(replay.estimate(prices).usd - 0.0057) < 1e-12);
});

test("a ledger takes input and cache counts that come only with message_delta, as the openai translator sends them, and counts a repeat once", () => {
  // The translator's shape: zeros at the start, the response's counts at its end. 1000 + 5×100 + 0.1×2000 + 1.25×400 = 2200.
  const late = new ResponseLedger();
  late.observe(stream({ type: "message_start", message: { id: "o1", model: "gpt", usage: { input_tokens: 0, output_tokens: 0 } } }));
  late.observe(
    stream({
      type: "message_delta",
      delta: {},
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 0 } },
    }),
  );
  assert.ok(Math.abs(late.estimate({ gpt: 1e-6 }).usd - 0.0022) < 1e-12, "a response cut before message_stop still counts its input");

  // A delta that repeats the start's cumulative counts adds nothing to them: 100 + 5×50 + 0.1×1000 = 450.
  const repeat = new ResponseLedger();
  repeat.observe(stream({ type: "message_start", message: { id: "a1", model: "sonnet", usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000 } } }));
  repeat.observe(stream({ type: "message_delta", delta: {}, usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000 } }));
  repeat.observe(stream({ type: "message_stop" }));
  assert.ok(Math.abs(repeat.estimate({ sonnet: 1e-6 }).usd - 0.00045) < 1e-12);
});

test("a transcript's usage counts each response once, at its last line, and only whole lines", () => {
  const file = subagentTranscript(tmp, "session-1", "a1");
  assert.equal(file, path.join(tmp, "session-1", "subagents", "agent-a1.jsonl"));
  const usage = new TranscriptUsage(file);
  usage.read();
  assert.equal(usage.cost({}), 0, "a transcript not written yet costs nothing");

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000 };
  const final = { ...partial, output_tokens: 400, server_tool_use: { web_search_requests: 2 } };
  fs.writeFileSync(
    file,
    [
      line("m1", "sonnet", partial),
      line("m1", "sonnet", final),
      line("m1", "sonnet", final, "user"),
      line("e1", "<synthetic>", { input_tokens: 0, output_tokens: 0 }),
      "not json with \"usage\"",
      "",
    ].join("\n") + line("m2", "sonnet", partial),
  );
  usage.read();
  // 10 + 5×400 + 2×1000 = 4010 input-token equivalents, plus two searches; m2's line is not finished.
  const first = 4010 * 2e-6 + 0.02;
  assert.ok(Math.abs((usage.cost({ sonnet: 2e-6 }) ?? 0) - first) < 1e-12);
  assert.equal(usage.cost({}), undefined, "no price for a model it used");

  fs.appendFileSync(file, `\n${line("m2", "sonnet", { ...partial, output_tokens: 50 })}\n`);
  usage.read();
  // m2: 10 + 5×50 + 2×1000 = 2260 more.
  assert.ok(Math.abs((usage.cost({ sonnet: 2e-6 }) ?? 0) - (first + 2260 * 2e-6)) < 1e-12);
});

test("a transcript's cache write with the 1-hour TTL, or with none, is weighted 2×, and one with the 5-minute TTL 1.25×", () => {
  const file = subagentTranscript(tmp, "session-2", "a2");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const split = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } };
  const unsplit = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 50 };
  fs.writeFileSync(file, `${line("m1", "sonnet", split)}\n${line("m2", "sonnet", unsplit)}\n`);
  const usage = new TranscriptUsage(file);
  usage.read();
  // m1: 100 at 1.25 and 200 at 2; m2's 50 have no TTL, so they count at the 1-hour rate, as a stream's do.
  assert.ok(Math.abs((usage.cost({ sonnet: 1 }) ?? 0) - (125 + 400 + 100)) < 1e-9);
});

/** A stream message of the main agent, or of a subagent with its Agent call's id. */
function stream(event: object, parent: string | null = null): SDKPartialAssistantMessage {
  return { type: "stream_event", event, parent_tool_use_id: parent, uuid: "00000000-0000-4000-8000-000000000000", session_id: "s" } as SDKPartialAssistantMessage;
}

test("a ledger prices the responses no result reported, from each response's final output and TTL split, and a result settles them", () => {
  const ledger = new ResponseLedger();
  // Input, cache and TTL come with message_start; the output tokens and web searches of a response come with its message_delta.
  ledger.observe(
    stream({
      type: "message_start",
      message: { id: "r1", model: "sonnet", usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200 } } },
    }),
  );
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 50, server_tool_use: null } }));
  ledger.observe(stream({ type: "message_stop" }));
  // 100 + 5×50 + 0.1×1000 + 2×200 = 850 input-token equivalents.
  assert.ok(Math.abs(ledger.estimate({ sonnet: 1e-6 }).usd - 0.00085) < 1e-12);

  // A subagent's response interleaves with the main agent's, which has no price: the subagent's is priced, with two searches.
  ledger.observe(stream({ type: "message_start", message: { id: "r2", model: "haiku", usage: { input_tokens: 5, output_tokens: 1 } } }));
  ledger.observe(
    stream({ type: "message_start", message: { id: "s1", model: "sonnet", usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 } } } }, "toolu_x"),
  );
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 20, server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 } } }, "toolu_x"));
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 7, server_tool_use: null } }));
  ledger.observe(stream({ type: "message_stop" }, "toolu_x"));
  ledger.observe(stream({ type: "message_stop" }));
  const estimate = ledger.estimate({ sonnet: 1e-6 });
  // The subagent's: 10 + 5×20 + 1.25×1000 = 1360 input-token equivalents, plus two searches. The haiku response adds nothing.
  assert.ok(Math.abs(estimate.usd - 0.00085 - (0.00136 + 0.02)) < 1e-12);
  assert.deepEqual(estimate.unpriced, ["haiku"]);
  assert.deepEqual(Object.keys(estimate.byModel), ["sonnet"]);

  ledger.settle();
  assert.deepEqual(ledger.estimate({ sonnet: 1e-6 }), { usd: 0, byModel: {}, tokens: {}, unpriced: [], complete: { usd: 0, byModel: {}, tokens: {} } });
});

test("a ledger counts a cache write whose TTL the usage does not give as a 1-hour one", () => {
  const ledger = new ResponseLedger();
  ledger.observe(stream({ type: "message_start", message: { id: "u1", model: "sonnet", usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 300 } } }));
  ledger.observe(stream({ type: "message_stop" }));
  // 300 cache writes at 2× the input price.
  assert.ok(Math.abs(ledger.estimate({ sonnet: 1 }).usd - 600) < 1e-9);
});

test("a cache read weighs 0.05× on Opus 5.5 and Sonnet 5.5, 0.1× on Haiku 5.5 and on any model not known", () => {
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-5-20261001", "claude-sonnet-5-5[1m]", "anthropic.claude-opus-5-5-v1:0"]) {
    assert.equal(cacheReadWeight(model), 0.05, model);
  }
  for (const model of ["claude-haiku-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-5-50", "sonnet", "some-other-model"]) {
    assert.equal(cacheReadWeight(model), 0.1, model);
  }
});

test("unit prices and transcript pricing use each model's own cache-read weight", () => {
  // 1000 input + 10000 cache reads at $1 per million input tokens: the reads add 0.05× or 0.1×.
  const reads = (costUSD: number) => modelUsage(costUSD, { input: 1000, output: 0, cacheRead: 10_000, cacheWrite: 0 });
  const prices = unitPrices({ "claude-opus-5-5": reads(0.0015), "claude-sonnet-5-5": reads(0.0015), "claude-haiku-5-5": reads(0.002), "claude-other": reads(0.002) });
  for (const model of Object.keys(prices)) assert.ok(Math.abs((prices[model] ?? 0) - 1e-6) < 1e-12, model);

  const file = path.join(tmp, "weights.jsonl");
  const usage = { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 10_000 };
  fs.writeFileSync(file, [line("o", "claude-opus-5-5", usage), line("s", "claude-sonnet-5-5", usage), line("h", "claude-haiku-5-5", usage), line("u", "claude-other", usage)].join("\n") + "\n");
  const transcript = new TranscriptUsage(file);
  transcript.read();
  assert.ok(Math.abs((transcript.cost(prices) ?? 0) - (0.0015 + 0.0015 + 0.002 + 0.002)) < 1e-12);

  const ledger = new ResponseLedger();
  for (const [id, model] of [["a", "claude-opus-5-5"], ["b", "claude-haiku-5-5"]] as const) {
    ledger.observe(stream({ type: "message_start", message: { id, model, usage } }));
    ledger.observe(stream({ type: "message_stop" }));
  }
  assert.ok(Math.abs(ledger.estimate(prices).usd - 0.0035) < 1e-12);
});

test("a ledger's tokens are counted by model, for a model with no price too, cache writes of both lifetimes together and placeholders left out", () => {
  const ledger = new ResponseLedger();
  ledger.observe(
    stream({
      type: "message_start",
      message: { id: "r1", model: "sonnet", usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } } },
    }),
  );
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 50, server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 } } }));
  ledger.observe(stream({ type: "message_stop" }));
  ledger.observe(stream({ type: "message_start", message: { id: "h1", model: "haiku", usage: { input_tokens: 5, output_tokens: 1 } } }));
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 9, server_tool_use: null } }));
  ledger.observe(stream({ type: "message_stop" }));
  ledger.observe(stream({ type: "message_start", message: { id: "e1", model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } } }));
  ledger.observe(stream({ type: "message_stop" }));

  const estimate = ledger.estimate({ sonnet: 1e-6 });
  assert.deepEqual(estimate.tokens, {
    sonnet: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 300, webSearches: 2 },
    haiku: { input: 5, output: 9, cacheRead: 0, cacheWrite: 0, webSearches: 0 },
  });
  assert.deepEqual(estimate.unpriced, ["haiku"], "the cost still skips it");
  assert.deepEqual(Object.keys(estimate.byModel), ["sonnet"]);
});

test("a transcript's tokens are by model whether or not it has a price, a response counted once, placeholders left out", () => {
  const file = subagentTranscript(tmp, "session-3", "a3");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 7, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } };
  const final = { ...partial, output_tokens: 400, server_tool_use: { web_search_requests: 1 } };
  fs.writeFileSync(file, [line("m1", "sonnet", partial), line("m1", "sonnet", final), line("m2", "haiku", { input_tokens: 3, output_tokens: 4 }), line("e1", "<synthetic>", { input_tokens: 1, output_tokens: 1 }), ""].join("\n"));
  const usage = new TranscriptUsage(file);
  assert.deepEqual(usage.tokens(), {});
  usage.read();
  assert.equal(usage.cost({ sonnet: 1e-6 }), undefined, "haiku has no price");
  assert.deepEqual(usage.tokens(), {
    sonnet: { input: 10, output: 400, cacheRead: 7, cacheWrite: 300, webSearches: 1 },
    haiku: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, webSearches: 0 },
  });
});

test("modelSpend reads a result's modelUsage into cost and tokens by model, and addTokens sums them", () => {
  const usage = { ...modelUsage(0.5, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, webSearches: 1 }), thinkingTokens: 5 };
  const spend = modelSpend({ sonnet: usage, haiku: modelUsage(0.1, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }) });
  assert.deepEqual(spend.modelCostUsd, { sonnet: 0.5, haiku: 0.1 });
  assert.deepEqual(spend.modelTokens.sonnet, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, webSearches: 1, thinking: 5 });
  assert.equal("thinking" in (spend.modelTokens.haiku ?? {}), false);
  assert.deepEqual(modelSpend(undefined), { modelCostUsd: {}, modelTokens: {} });

  const total = new Map();
  addTokens(total, spend.modelTokens);
  addTokens(total, { sonnet: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, webSearches: 1 } });
  assert.deepEqual(total.get("sonnet"), { input: 11, output: 21, cacheRead: 31, cacheWrite: 41, webSearches: 2, thinking: 5 });
  assert.equal(modelSpend({ x: { ...usage, inputTokens: -3, outputTokens: Number.NaN } }).modelTokens.x?.input, 0, "a count that is not a whole number counts zero");
});

test("a ledger tells the responses that ended from a cut one, per stream, and a result settles both", () => {
  const ledger = new ResponseLedger();
  const start = (id: string, model: string, parent: string | null = null) =>
    ledger.observe(stream({ type: "message_start", message: { id, model, usage: { input_tokens: 10, output_tokens: 1 } } }, parent));
  start("r1", "sonnet");
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 20 } }));
  ledger.observe(stream({ type: "message_stop" }));
  // A subagent's response ends while the main agent's second is still open: the stop is its own.
  start("r2", "sonnet");
  start("s1", "sonnet", "toolu_x");
  ledger.observe(stream({ type: "message_stop" }, "toolu_x"));
  start("h1", "haiku");

  const all = ledger.estimate({ sonnet: 1 });
  // r1 (10 + 5×20), r2 (10 + 5×1, cut) and s1 (10 + 5×1, ended) at 1 per input-token equivalent; haiku has no price.
  assert.equal(all.usd, 110 + 15 + 15);
  assert.equal(all.complete.usd, 110 + 15, "r1 and the subagent's s1");
  assert.deepEqual(all.complete.byModel, { sonnet: 125 });
  assert.deepEqual(all.complete.tokens, { sonnet: { input: 20, output: 21, cacheRead: 0, cacheWrite: 0, webSearches: 0 } });
  assert.deepEqual(all.unpriced, ["haiku"]);

  ledger.settle();
  assert.deepEqual(ledger.estimate({ sonnet: 1 }).complete, { usd: 0, byModel: {}, tokens: {} });
});

// --- a provider's own prices (#585) ----------------------------------------------------------------------------------

const close = (a: number | undefined, b: number, what: string) => assert.ok(Math.abs((a ?? NaN) - b) < 1e-12, `${what}: ${a} is not ${b}`);

test("a model without a price row keeps Anthropic's weights and $0.01 a search", () => {
  assert.deepEqual(weightsOf("claude-sonnet-5-5"), { output: 5, cacheRead: 0.05, cacheWrite: 1.25, cacheWrite1h: 2, webSearchUsd: 0.01 });
  assert.deepEqual(weightsOf("claude-opus-5-5"), { output: 5, cacheRead: 0.05, cacheWrite: 1.25, cacheWrite1h: 2, webSearchUsd: 0.01 });
  assert.deepEqual(weightsOf("claude-haiku-5-5"), { output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, webSearchUsd: 0.01 });
  assert.deepEqual(weightsOf("some-other-model"), { output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, webSearchUsd: 0.01 });
});

test("DeepSeek's models take their ratios from their rows: Flash output 4×, cache read 0.02×; V4 Pro 3× and 1/30×; writes 1×, searches free", () => {
  const flash = weightsOf("deepseek-flash");
  close(flash.output, 4, "flash output");
  close(flash.cacheRead, 0.02, "flash cache read");
  close(flash.cacheWrite, 1, "flash 5-minute write");
  close(flash.cacheWrite1h, 1, "flash 1-hour write");
  assert.equal(flash.webSearchUsd, 0);
  const pro = weightsOf("DeepSeek-V4-Pro");
  close(pro.output, 3, "pro output");
  close(pro.cacheRead, 1 / 30, "pro cache read");
  assert.equal(pro.webSearchUsd, 0);
});

test("on deepseek-flash a background subagent's share is priced at DeepSeek's ratios from the rate the query's managed figure implies", () => {
  // The spike's query (#585): 11,322 input, 10,368 cache-read and 398 output tokens, which the SDK priced at Flash's peak row:
  // 11,322 × 0.30 + 10,368 × 0.006 + 398 × 1.20 per million = $0.003936408. Two searches add nothing.
  const query = modelUsage(0.003936408, { input: 11_322, output: 398, cacheRead: 10_368, cacheWrite: 0, webSearches: 2 });
  const prices = unitPrices({ "deepseek-flash": query });
  close(prices["deepseek-flash"], 0.3e-6, "the unit price is Flash's input rate");

  // A subagent's two responses: 1000 input, 500 output and 2000 cache reads with two searches; then 100 input and 50 output.
  const file = path.join(tmp, "deepseek.jsonl");
  fs.writeFileSync(
    file,
    [
      line("d1", "deepseek-flash", { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, server_tool_use: { web_search_requests: 2 } }),
      line("d2", "deepseek-flash", { input_tokens: 100, output_tokens: 50 }),
    ].join("\n") + "\n",
  );
  const transcript = new TranscriptUsage(file);
  transcript.read();
  // 1100 × 0.30 + 550 × 1.20 + 2000 × 0.006 per million = $0.001002; at Anthropic's ratios it would be $0.0012 + $0.02.
  close(transcript.cost(prices), 0.001002, "the subagent's cost");

  // The same responses carried by a stream and never reported: priced the same way.
  const ledger = new ResponseLedger();
  ledger.observe(stream({ type: "message_start", message: { id: "s1", model: "deepseek-flash", usage: { input_tokens: 1000, cache_read_input_tokens: 2000 } } }, "toolu_1"));
  ledger.observe(stream({ type: "message_delta", delta: {}, usage: { output_tokens: 500, server_tool_use: { web_search_requests: 2 } } }, "toolu_1"));
  ledger.observe(stream({ type: "message_stop" }, "toolu_1"));
  close(ledger.estimate(prices).usd, 0.000912, "the unreported response");
});

test("a deepseek-flash record's cost is split over its classes at DeepSeek's ratios, and the parts add up to it", () => {
  const split = splitCost("deepseek-flash", { input: 11_322, output: 398, cacheRead: 10_368, cacheWrite: 0, webSearches: 2 }, 0.003936408);
  assert.ok(split);
  close(split.input, 0.0033966, "input");
  close(split.output, 0.0004776, "output");
  close(split.cacheRead, 0.000062208, "cache read");
  close(split.cacheWrite, 0, "cache write");
  close(split.webSearch, 0, "web search");
});

test("the SDK's $0.01 a search on a managed DeepSeek row is replaced by DeepSeek's price, none, in the model's cost and the total", () => {
  // Measured on deepseek-flash, off-peak (#585): 13,230 input, 656 output, 7,296 cache-read tokens and one search, reported as
  // $0.0124. The tokens at Flash's off-peak row are 13,230 × 0.15 + 656 × 0.60 + 7,296 × 0.003 per million = $0.0024.
  const flash = { ...modelUsage(0.0124, { input: 13_230, output: 656, cacheRead: 7_296, cacheWrite: 0, webSearches: 1 }), costBasis: "managed" as const };
  const fixed = atProviderSearchPrice({ total_cost_usd: 0.0124, modelUsage: { "deepseek-flash": flash } });
  close(fixed.total_cost_usd, 0.0024, "the total");
  close(fixed.modelUsage["deepseek-flash"]?.costUSD, 0.0024, "the model's cost");
  assert.equal(fixed.modelUsage["deepseek-flash"]?.webSearchRequests, 1, "the count of searches stays");
  close(unitPrices(fixed.modelUsage)["deepseek-flash"], 0.15e-6, "the unit price is Flash's off-peak input rate");

  // A cost too small to hold the charge goes to zero, never below.
  const tiny = atProviderSearchPrice({ total_cost_usd: 0.004, modelUsage: { "deepseek-flash": { ...flash, costUSD: 0.004, webSearchRequests: 3 } } });
  assert.equal(tiny.modelUsage["deepseek-flash"]?.costUSD, 0);
  assert.equal(tiny.total_cost_usd, 0);
});

test("a result priced at list prices, at an unknown model's guess, or with no searches is returned as it is", () => {
  const claude = { ...modelUsage(0.05, { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0, webSearches: 2 }), costBasis: "list" as const };
  const listed = { total_cost_usd: 0.05, modelUsage: { "claude-sonnet-5-5": claude } };
  assert.equal(atProviderSearchPrice(listed), listed);
  const managedClaude = { total_cost_usd: 0.05, modelUsage: { "claude-sonnet-5-5": { ...claude, costBasis: "managed" as const } } };
  assert.equal(atProviderSearchPrice(managedClaude), managedClaude, "a managed model with no row of Alfred's");
  const guessed = { total_cost_usd: 0.05, modelUsage: { "deepseek-flash": { ...claude, costBasis: "unknown" as const } } };
  assert.equal(atProviderSearchPrice(guessed), guessed);
  const none = { total_cost_usd: 0.05, modelUsage: { "deepseek-flash": { ...claude, webSearchRequests: 0, costBasis: "managed" as const } } };
  assert.equal(atProviderSearchPrice(none), none);
  const empty = { total_cost_usd: 0 };
  assert.equal(atProviderSearchPrice(empty), empty);
});
