// A provider's own prices, for a provider whose models Claude Code has no list price for (#585). Alfred hands the rates in
// force when a query starts to the SDK as host-managed `modelPricing`, and the SDK prices every response of that query at
// them: run cards, the run log, the caps and maxBudgetUsd then read what the provider charges. cost.ts takes its ratios
// (output, cache read and cache write against input) from the same rows. Leaf module: no imports.

/** USD per 1M tokens, the five rates a `modelPricing` row needs. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** The hours of the week a peak rate applies to: UTC weekdays (0 Sunday … 6 Saturday) and UTC hour ranges, each [from, to). */
export interface PeakSchedule {
  days: readonly number[];
  hours: readonly (readonly [number, number])[];
  rates: Rates;
}

/** A model's prices: its off-peak rates, and its peak rates with when they apply. */
export interface PriceRow extends Rates {
  peak?: PeakSchedule;
}

/** What a provider charges: its models' rows by model ID, and its price per server-side web search. */
export interface ProviderPricing {
  models: Readonly<Record<string, PriceRow>>;
  webSearchUsd: number;
}

const WEEKDAYS = [1, 2, 3, 4, 5] as const;
/** DeepSeek's peak hours, Monday to Friday: 01:00–04:00 and 06:00–10:00 UTC. Chinese public holidays count as ordinary days. */
const DEEPSEEK_PEAK_HOURS = [
  [1, 4],
  [6, 10],
] as const;

/** A row whose cache writes cost what an uncached input token does: DeepSeek caches on its own and never reports a write. */
function deepseekRow(offPeak: { hit: number; miss: number; output: number }, peak: { hit: number; miss: number; output: number }): PriceRow {
  const rates = (p: typeof offPeak): Rates => ({ input: p.miss, output: p.output, cacheRead: p.hit, cacheWrite5m: p.miss, cacheWrite1h: p.miss });
  return { ...rates(offPeak), peak: { days: WEEKDAYS, hours: DEEPSEEK_PEAK_HOURS, rates: rates(peak) } };
}

/**
 * DeepSeek's prices, from https://api-docs.deepseek.com/quick_start/pricing (checked 2026-12-12). The server-side web search a
 * model call triggers is not billed per request since 2026-11-18.
 */
export const DEEPSEEK_PRICING: ProviderPricing = {
  models: {
    "deepseek-flash": deepseekRow({ hit: 0.003, miss: 0.15, output: 0.6 }, { hit: 0.006, miss: 0.3, output: 1.2 }),
    "deepseek-v4-pro": deepseekRow({ hit: 0.022, miss: 0.66, output: 1.98 }, { hit: 0.044, miss: 1.32, output: 3.96 }),
  },
  webSearchUsd: 0,
};

/** Whether `at` falls in the schedule's peak hours. */
export function isPeak(schedule: PeakSchedule, at: Date): boolean {
  if (!schedule.days.includes(at.getUTCDay())) return false;
  const hour = at.getUTCHours();
  return schedule.hours.some(([from, to]) => hour >= from && hour < to);
}

/**
 * How long before a peak window a query already counts as a peak one, in minutes. The SDK takes one price document per query,
 * so a query that starts just before a window and runs into it would otherwise record its peak part at off-peak prices (#591).
 */
export const PEAK_LEAD_MINUTES = 60;

/** Whether a query starting at `at` is priced at peak rates: it starts in a peak window, or within the lead time before one. */
export function isPeakOrLead(schedule: PeakSchedule, at: Date): boolean {
  return isPeak(schedule, at) || isPeak(schedule, new Date(at.getTime() + PEAK_LEAD_MINUTES * 60_000));
}

/** The rates of `row` for a query starting at `at`: its peak rates in its peak hours and the lead time before them, else its off-peak ones. */
export function ratesAt(row: PriceRow, at: Date): Rates {
  if (row.peak && isPeakOrLead(row.peak, at)) return { ...row.peak.rates };
  const { peak: _peak, ...rates } = row;
  return rates;
}

/** The `modelPricing.overrides` of the managed settings for a query that starts at `at`: every row, at its rate then. */
export function pricingOverrides(pricing: ProviderPricing, at: Date): Record<string, Rates> {
  return Object.fromEntries(Object.entries(pricing.models).map(([model, row]) => [model, ratesAt(row, at)]));
}

/**
 * OpenAI's standard-tier list prices for the openai profile's two models, from https://developers.openai.com/api/docs/pricing
 * (checked 2026-12-14; the page's rates for prompts up to 272K tokens, which are the only rates it lists for these two models:
 * Alfred compacts long before that, ALFRED_COMPACT_TOKENS, 100K by default). Since GPT-5.6 a write to the
 * prompt cache is billed instead of the uncached input: the 30-minute write (the default, priced here as cacheWrite5m) at
 * 1.25× the input rate, the 12-hour one (cacheWrite1h) at 2.5×, per https://developers.openai.com/api/docs/guides/prompt-caching.
 * The web search tool is $10 per 1,000 calls, its content tokens billed at the model's rates inside the usage.
 */
export const OPENAI_PRICING: ProviderPricing = {
  models: {
    "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 20 },
    "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.25 },
  },
  webSearchUsd: 0.01,
};
