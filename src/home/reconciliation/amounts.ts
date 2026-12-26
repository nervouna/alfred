import { z } from "zod";

import type { AgentUserState } from "../../agent/state.ts";
import { DEFAULT_BOT_ID } from "../../api/schema.ts";
import type { RunRecord } from "../../runs.ts";

export type Counters = Pick<AgentUserState, "totalCostUsd" | "spendDay" | "spendDayUsd" | "spendMonth" | "spendMonthUsd">;

export const amount = z.number().nonnegative();

const decimalPlaces = -Math.floor(Math.log10(Number.MIN_VALUE));

function units(value: number) {
  const [mantissa = "", exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const scale = decimalPlaces + Number(exponent) - fraction.length;
  return BigInt(whole + fraction) * 10n ** BigInt(scale);
}

function decimal(value: bigint): string {
  if (value < 0n) return "-" + decimal(-value);
  const digits = String(value).padStart(decimalPlaces + 1, "0");
  const fraction = digits.slice(-decimalPlaces).replace(/0+$/, "");
  return digits.slice(0, -decimalPlaces) + (fraction ? "." + fraction : "");
}

export function usd(value: unknown) {
  const parsed = amount.safeParse(value);
  return parsed.success ? decimal(units(parsed.data)) : null;
}

function calendar(timeZone: string) {
  if (typeof timeZone !== "string" || !timeZone) return;
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return;
  }
}

function add(rows: Map<string, bigint>, key: string, value: bigint) {
  rows.set(key, (rows.get(key) ?? 0n) + value);
}

function totals(rows: Map<string, bigint>) {
  return Object.fromEntries(Array.from(rows, ([key, value]) => [key, decimal(value)]));
}

export function spend(records: RunRecord[], complete: boolean, owner: Counters | undefined, timeZone: string) {
  const clock = calendar(timeZone);
  const byBot = new Map<string, bigint>();
  const byStartDay = new Map<string, bigint>();
  let known = 0n;
  let estimated = 0n;
  const charges = records.map(record => {
    const cost = units(record.costUsd);
    const start = clock?.format(new Date(record.startedAt));
    const end = record.endedAt && clock?.format(new Date(record.endedAt));
    known += cost;
    if (record.costEstimated) estimated += cost;
    add(byBot, record.botId ?? DEFAULT_BOT_ID, cost);
    if (start) add(byStartDay, start, cost);
    return { start, end, cost, costUsd: record.costUsd };
  });

  function compare(period: string | null, counter: unknown) {
    const reported = amount.safeParse(counter).data;
    const reportedUsd = usd(reported);
    let attributable = 0n;
    let legacyUsd = 0;
    let certain = complete && period !== null && (period === "total" || !!clock);
    for (const { start, end, cost, costUsd } of charges) {
      if (period !== "total") {
        if (!period || !start || !end) {
          certain = false;
          break;
        }
        const first = start.slice(0, period.length);
        const last = end.slice(0, period.length);
        if (first > period || last < period) continue;
        if (first !== last && cost > 0n) {
          certain = false;
          break;
        }
      }
      attributable += cost;
      legacyUsd += costUsd;
    }
    const differenceUsd = certain && reported !== undefined ? decimal(units(reported) - attributable) : null;
    let status = "unverified";
    if (differenceUsd !== null) {
      const matches = differenceUsd === "0" || reported === legacyUsd;
      status = matches ? "match" : "mismatch";
    }
    return { period, reportedUsd, attributableUsd: certain ? decimal(attributable) : null, differenceUsd, status };
  }

  const day = z.iso.date().safeParse(owner?.spendDay);
  const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).safeParse(owner?.spendMonth);
  return {
    owner: {
      day: compare(day.data ?? null, owner?.spendDayUsd),
      month: compare(month.data ?? null, owner?.spendMonthUsd),
      total: compare("total", owner?.totalCostUsd),
    },
    model: {
      knownUsd: decimal(known), totalUsd: complete ? decimal(known) : null, estimatedUsd: decimal(estimated),
      byStartDay: complete && clock ? totals(byStartDay) : null,
      byBot: complete ? totals(byBot) : null,
    },
  };
}

function totalUnits(values: number[]) {
  return values.reduce((total, value) => total + units(value), 0n);
}

export function exceeds(values: number[], cost: number) {
  return totalUnits(values) > units(cost);
}

export function sum(values: number[]) {
  return decimal(totalUnits(values));
}
