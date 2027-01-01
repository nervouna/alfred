import type { ModelCost } from "@earendil-works/pi-ai";
import { z } from "zod";

import { OPENAI_PRICING, type Rates } from "../../agent/pricing.ts";

const count = z.int().nonnegative();
const terminal = z.object({
  id: z.string().min(1),
  model: z.string(),
  service_tier: z.literal("default"),
  status: z.enum(["completed", "incomplete", "failed"]),
  usage: z.object({
    input_tokens: count,
    output_tokens: count,
    total_tokens: count,
    input_tokens_details: z.object({
      cached_tokens: count,
      cache_write_tokens: count.optional(),
      cache_write_tokens_details: z.object({ ttl_30m_tokens: count, ttl_12h_tokens: count }).nullable().optional(),
    }),
    output_tokens_details: z.object({ reasoning_tokens: count.optional() }).optional(),
  }),
});

function nanos(tokens: number, price: number) {
  return BigInt(tokens) * BigInt(price * 1000);
}

function micros(amount: bigint) {
  const rounded = Number((amount + 999n) / 1000n);
  if (!Number.isSafeInteger(rounded)) throw new Error("Unrepresentable reply cost");
  return rounded;
}

function rates(model: string, cost: ModelCost): Rates {
  const price = OPENAI_PRICING.models[model];
  if (!Object.hasOwn(OPENAI_PRICING.models, model) || !price || price.peak ||
      price.input !== cost.input || price.output !== cost.output ||
      price.cacheRead !== cost.cacheRead || price.cacheWrite5m !== cost.cacheWrite) {
    throw new Error("Missing or inconsistent reply prices");
  }
  return price;
}

export function meter(model: string, cost: ModelCost, inputLimit: number, outputLimit: number) {
  const price = rates(model, cost);
  const inputRate = Math.max(price.input, price.cacheRead, price.cacheWrite5m);
  const maxMicros = micros(nanos(inputLimit, inputRate) + nanos(outputLimit, price.output));
  let terminals = 0;
  let actual: number | null = null;
  let accepted = false;

  function observe(value: unknown) {
    if (!value || typeof value !== "object" || !("type" in value)) return;
    if (value.type !== "response.completed" && value.type !== "response.incomplete" && value.type !== "response.failed") return;
    terminals++;
    if (terminals !== 1 || !("response" in value)) return;
    const parsed = terminal.safeParse(value.response);
    if (!parsed.success) return;
    const response = parsed.data;
    if (response.model !== model || "response." + response.status !== value.type) return;
    const { input_tokens: input, output_tokens: output, total_tokens: total } = response.usage;
    const { cached_tokens: cached, cache_write_tokens: written = 0, cache_write_tokens_details: ttl } = response.usage.input_tokens_details;
    const reasoning = response.usage.output_tokens_details?.reasoning_tokens ?? 0;
    if (input + output !== total || reasoning > output || cached + written > input) return;
    const long = ttl?.ttl_12h_tokens ?? 0;
    if (ttl && ttl.ttl_30m_tokens + long !== written) return;
    const tier = cost.tiers?.find(item => input > item.inputTokensAbove);
    const bill = nanos(input - cached - written, tier?.input ?? price.input)
      + nanos(cached, tier?.cacheRead ?? price.cacheRead)
      + nanos(written - long, tier?.cacheWrite ?? price.cacheWrite5m)
      + nanos(long, tier ? tier.input * 2.5 : price.cacheWrite1h)
      + nanos(output, tier?.output ?? price.output);
    const reported = micros(bill);
    if (reported <= maxMicros && (input > inputLimit || output > outputLimit)) return;
    actual = reported;
    accepted = response.status === "completed" && input > 0 && output > 0 && actual <= maxMicros;
  }

  return {
    maxMicros, observe,
    charge: () => terminals === 1 ? actual : null,
    accepted: () => terminals === 1 && accepted,
  };
}
