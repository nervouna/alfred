// What `node src/cli.ts friction` prints: counts of the ledger's records and nothing of their text. It reads the file and
// writes nothing, so it works while Alfred runs.

import { localDate } from "../files.ts";
import { SIGNALS } from "./store.ts";
import type { FrictionRecord } from "./store.ts";

/** The Monday (local) of the week the time falls in, as YYYY-MM-DD. */
export function weekOf(iso: string): string {
  const day = new Date(iso);
  const monday = new Date(day.getFullYear(), day.getMonth(), day.getDate() - ((day.getDay() + 6) % 7));
  return localDate(monday);
}

/** The lines of the summary: records in all, by signal, by verdict (unmarked included), by week, and how many name an earlier one. */
export function summarize(records: Pick<FrictionRecord, "signal" | "verdict" | "foundAt" | "sameAs">[]): string[] {
  const signals = SIGNALS.map((signal) => `${signal} ${records.filter((record) => record.signal === signal).length}`);
  const verdicts = ["right", "wrong"].map((value) => `${value} ${records.filter((record) => record.verdict?.value === value).length}`);
  const weeks = new Map<string, number>();
  for (const record of [...records].sort((a, b) => Date.parse(a.foundAt) - Date.parse(b.foundAt))) weeks.set(weekOf(record.foundAt), (weeks.get(weekOf(record.foundAt)) ?? 0) + 1);
  return [
    `records: ${records.length}`,
    `by signal: ${signals.join(", ")}`,
    `by verdict: ${verdicts.join(", ")}, unmarked ${records.filter((record) => record.verdict === undefined).length}`,
    `by week (from Monday): ${weeks.size ? [...weeks].map(([week, count]) => `${week} ${count}`).join(", ") : "none"}`,
    `naming an earlier one: ${records.filter((record) => record.sameAs !== undefined).length}`,
  ];
}
