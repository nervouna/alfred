// The price rows of a provider profile (#585) at a peak and an off-peak instant, and the managed settings Alfred hands the SDK
// from them. Pure: no model is called and nothing is read from the environment but ALFRED_PROVIDER.

import assert from "node:assert/strict";
import { test } from "node:test";

import { PROVIDERS, managedPricingArgs } from "./config.ts";
import { DEEPSEEK_PRICING, pricingOverrides, ratesAt } from "./pricing.ts";

const FLASH_OFF_PEAK = { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite5m: 0.15, cacheWrite1h: 0.15 };
const FLASH_PEAK = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite5m: 0.3, cacheWrite1h: 0.3 };
const PRO_OFF_PEAK = { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite5m: 0.66, cacheWrite1h: 0.66 };
const PRO_PEAK = { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite5m: 1.32, cacheWrite1h: 1.32 };

/** Instants in UTC: 2026-12-14 is a Monday, 2026-12-18 a Friday, 2026-12-12 a Saturday and 2026-12-13 a Sunday. */
const PEAK = ["2026-12-14T01:00:00Z", "2026-12-14T02:30:00Z", "2026-12-14T03:59:59Z", "2026-12-16T06:00:00Z", "2026-12-18T09:59:59Z"];
/** Off-peak by the clock but within 60 minutes before a window: Monday 00:01 and 00:59, Tuesday 05:30. */
const LEAD = ["2026-12-14T00:01:00Z", "2026-12-14T00:59:00Z", "2026-12-14T00:30:00Z", "2026-12-15T05:30:00Z", "2026-12-15T05:00:00Z"];
/** Off-peak and out of every lead: Sunday 23:59, Tuesday 04:30 (a window starts in 90 minutes), Friday 10:00 and 23:30, Saturday 00:30. */
const NO_LEAD = ["2026-12-13T23:59:00Z", "2026-12-15T04:30:00Z", "2026-12-18T10:00:00Z", "2026-12-18T23:30:00Z", "2026-12-19T00:30:00Z"];
const OFF_PEAK = ["2026-12-14T04:00:00Z", "2026-12-18T10:00:00Z", "2026-12-18T23:00:00Z", "2026-12-12T02:00:00Z", "2026-12-13T07:00:00Z"];

/** The managed settings document that managedPricingArgs() puts on the command line, parsed. */
function managedAt(at: string): unknown {
  const raw = managedPricingArgs(new Date(at)).extraArgs?.["managed-settings"];
  return raw === undefined ? undefined : JSON.parse(raw);
}

test("DeepSeek's rows: Flash and V4 Pro at the published rates, cache writes at the uncached input rate, free web search", () => {
  assert.equal(PROVIDERS.deepseek.pricing, DEEPSEEK_PRICING);
  assert.deepEqual(Object.keys(DEEPSEEK_PRICING.models).sort(), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.equal(DEEPSEEK_PRICING.webSearchUsd, 0);
  assert.equal("pricing" in PROVIDERS.anthropic, false, "the Anthropic profile has no rows");
});

test("at a peak instant (01:00–04:00 and 06:00–10:00 UTC, Monday to Friday) every row is at its peak rate", () => {
  for (const at of PEAK) {
    assert.deepEqual(pricingOverrides(DEEPSEEK_PRICING, new Date(at)), { "deepseek-flash": FLASH_PEAK, "deepseek-v4-pro": PRO_PEAK }, at);
  }
});

test("a query starting within 60 minutes before a window is at peak rates, including across midnight", () => {
  for (const at of LEAD) {
    assert.deepEqual(pricingOverrides(DEEPSEEK_PRICING, new Date(at)), { "deepseek-flash": FLASH_PEAK, "deepseek-v4-pro": PRO_PEAK }, at);
  }
});

test("outside a window and its lead (Sunday night, 04:30, after 10:00, Friday night, Saturday) every row is at its off-peak rate", () => {
  for (const at of NO_LEAD) {
    assert.deepEqual(pricingOverrides(DEEPSEEK_PRICING, new Date(at)), { "deepseek-flash": FLASH_OFF_PEAK, "deepseek-v4-pro": PRO_OFF_PEAK }, at);
  }
});

test("at an off-peak instant (the hours between, the ends of each range, the weekend) every row is at its off-peak rate", () => {
  for (const at of OFF_PEAK) {
    assert.deepEqual(pricingOverrides(DEEPSEEK_PRICING, new Date(at)), { "deepseek-flash": FLASH_OFF_PEAK, "deepseek-v4-pro": PRO_OFF_PEAK }, at);
  }
});

test("a row's rates never carry its schedule, and a row without one is the same at every hour", () => {
  const row = { input: 1, output: 2, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 };
  for (const at of [...PEAK, ...OFF_PEAK]) assert.deepEqual(ratesAt(row, new Date(at)), row);
  const flash = DEEPSEEK_PRICING.models["deepseek-flash"];
  assert.ok(flash);
  assert.equal("peak" in ratesAt(flash, new Date(PEAK[0] ?? "")), false);
  assert.equal("peak" in ratesAt(flash, new Date(OFF_PEAK[0] ?? "")), false);
});

test("on deepseek the query gets --managed-settings with modelPricing.overrides at the rate in force when it starts", async () => {
  const saved = process.env.ALFRED_PROVIDER;
  process.env.ALFRED_PROVIDER = "deepseek";
  try {
    assert.deepEqual(Object.keys(managedPricingArgs(new Date(PEAK[1] ?? "")).extraArgs ?? {}), ["managed-settings"]);
    assert.deepEqual(managedAt(PEAK[1] ?? ""), { modelPricing: { overrides: { "deepseek-flash": FLASH_PEAK, "deepseek-v4-pro": PRO_PEAK } } });
    assert.deepEqual(managedAt(OFF_PEAK[5] ?? ""), { modelPricing: { overrides: { "deepseek-flash": FLASH_OFF_PEAK, "deepseek-v4-pro": PRO_OFF_PEAK } } });
  } finally {
    if (saved === undefined) delete process.env.ALFRED_PROVIDER;
    else process.env.ALFRED_PROVIDER = saved;
  }
});

test("on anthropic there are no arguments at all, at any hour", () => {
  const saved = process.env.ALFRED_PROVIDER;
  delete process.env.ALFRED_PROVIDER;
  try {
    for (const at of [...PEAK, ...OFF_PEAK]) assert.deepEqual(managedPricingArgs(new Date(at)), {});
    process.env.ALFRED_PROVIDER = "anthropic";
    assert.deepEqual(managedPricingArgs(), {});
  } finally {
    if (saved === undefined) delete process.env.ALFRED_PROVIDER;
    else process.env.ALFRED_PROVIDER = saved;
  }
});
