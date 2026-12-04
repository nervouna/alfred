// What `node src/cli.ts friction` prints: counts of the ledger's records, by day and week against the runs of Alfred's chat, and
// nothing of their text. It reads the files and writes nothing, so it works while Alfred runs.

import { localDate } from "../files.ts";
import type { RunRecord } from "../runs.ts";
import { SIGNALS } from "./store.ts";
import type { FrictionRecord } from "./store.ts";

/** The Monday (local) of the week the time falls in, as YYYY-MM-DD. */
export function weekOf(iso: string): string {
  const day = new Date(iso);
  const monday = new Date(day.getFullYear(), day.getMonth(), day.getDate() - ((day.getDay() + 6) % 7));
  return localDate(monday);
}

type SummaryRecord = Pick<FrictionRecord, "source" | "signal" | "verdict" | "foundAt" | "sameAs" | "botId"> & Partial<Pick<FrictionRecord, "quotes" | "facts">>;

/** What the by-day lines need beyond the ledger. A part left out (an unreadable file) makes the lines that need it say so. */
export interface SummaryContext {
  /** The finished runs, from the run log. */
  runs?: Pick<RunRecord, "id" | "kind" | "taskId" | "botId" | "startedAt">[];
  /** The time of each message a record quotes, by message id, from the event log. */
  messageTimes?: Map<string, string>;
  /** The local day (YYYY-MM-DD) the by-day lines end on; today by default. */
  today?: string;
}

/** A local day (YYYY-MM-DD) as a Date at local noon, which stays on that day when days are added. */
function dayDate(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12);
}

function addDays(day: string, n: number): string {
  const date = dayDate(day);
  date.setDate(date.getDate() + n);
  return localDate(date);
}

function weekOfDay(day: string): string {
  return weekOf(dayDate(day).toISOString());
}

function earliest(times: (string | undefined)[]): string | undefined {
  const valid = times.filter((time): time is string => time !== undefined && !Number.isNaN(Date.parse(time)));
  return valid.length ? valid.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) : undefined;
}

/** The local day a record is about, and whether it fell back to the day it was stored. */
function dayOf(record: SummaryRecord, runStarts: Map<string, string>, messageTimes: Map<string, string>): { day: string; stored: boolean } {
  const message = earliest((record.quotes ?? []).map((quote) => messageTimes.get(quote.messageId)));
  if (message) return { day: localDate(new Date(message)), stored: false };
  const run = earliest((record.facts ?? []).map((fact) => runStarts.get(fact)));
  if (run) return { day: localDate(new Date(run)), stored: false };
  return { day: localDate(new Date(record.foundAt)), stored: true };
}

function rate(records: number, runs: number): string {
  return runs ? ((records * 100) / runs).toFixed(1) : "-";
}

/** The lines on the records by day and by week against the runs of Alfred's chat. */
function againstRuns(records: SummaryRecord[], context: SummaryContext | undefined): string[] {
  if (!context?.runs || !context.messageTimes) {
    const lacking = !context ? "no run log or event log given" : !context.runs ? "the run log could not be read" : "the event log could not be read";
    return [`by day: not available (${lacking})`, `by week, Alfred's chat: not available (${lacking})`];
  }
  if (!records.length) return ["by day: none", "by week, Alfred's chat: none"];
  const { runs, messageTimes } = context;
  const runStarts = new Map(runs.map((run) => [run.id, run.startedAt]));
  const dated = records.map((record) => ({ record, ...dayOf(record, runStarts, messageTimes) }));
  // The runs of Alfred's chat by the local day they started: kind task, no taskId, no botId, any end status.
  const chatRuns = new Map<string, number>();
  for (const run of runs) {
    if (run.kind !== "task" || run.taskId !== undefined || run.botId !== undefined || Number.isNaN(Date.parse(run.startedAt))) continue;
    const day = localDate(new Date(run.startedAt));
    chatRuns.set(day, (chatRuns.get(day) ?? 0) + 1);
  }
  const first = dated.map((d) => d.day).reduce((a, b) => (b < a ? b : a));
  const last = [context.today ?? localDate(), ...dated.map((d) => d.day)].reduce((a, b) => (b > a ? b : a));
  const stored = dated.filter((d) => d.stored).length;
  const out = [`by day (of the conversation; ${stored} by the day stored):`];
  for (let day = first; day <= last; day = addDays(day, 1)) {
    const mine = dated.filter((d) => d.day === day).map((d) => d.record);
    const own = mine.filter((record) => record.botId === undefined).length;
    const count = (signal: string) => mine.filter((record) => record.signal === signal).length;
    const runCount = chatRuns.get(day) ?? 0;
    out.push(`${day}: records ${mine.length} (corrected ${count("corrected")}, complained ${count("complained")}), chat runs ${runCount}, per 100 runs ${rate(own, runCount)}`);
  }
  // Runs before the earliest record's day are left out: no reading covered them.
  const weeks: string[] = [];
  for (let week = weekOfDay(first); week <= last; week = addDays(week, 7)) {
    const own = dated.filter((d) => d.record.botId === undefined && weekOfDay(d.day) === week).length;
    let runCount = 0;
    for (const [day, n] of chatRuns) if (day >= first && weekOfDay(day) === week) runCount += n;
    weeks.push(`${week} records ${own}, chat runs ${runCount}, per 100 runs ${rate(own, runCount)}`);
  }
  out.push(`by week, Alfred's chat (runs from ${first}): ${weeks.join(", ")}`);
  return out;
}

/**
 * The lines of the summary: records in all, by signal, by verdict (unmarked included), by week, how many name an earlier
 * one, by source, then by day and by week against the runs of Alfred's chat, which need `context`.
 */
export function summarize(records: SummaryRecord[], context?: SummaryContext): string[] {
  const signals = SIGNALS.map((signal) => `${signal} ${records.filter((record) => record.signal === signal).length}`);
  const verdicts = ["right", "wrong"].map((value) => `${value} ${records.filter((record) => record.verdict?.value === value).length}`);
  const weeks = new Map<string, number>();
  for (const record of [...records].sort((a, b) => Date.parse(a.foundAt) - Date.parse(b.foundAt))) weeks.set(weekOf(record.foundAt), (weeks.get(weekOf(record.foundAt)) ?? 0) + 1);
  const sources = ["reading", "owner"].map((value) => `${value} ${records.filter((record) => record.source === value).length}`);
  return [
    `records: ${records.length}`,
    `by signal: ${signals.join(", ")}`,
    `by verdict: ${verdicts.join(", ")}, unmarked ${records.filter((record) => record.verdict === undefined).length}`,
    `by week (from Monday): ${weeks.size ? [...weeks].map(([week, count]) => `${week} ${count}`).join(", ") : "none"}`,
    `naming an earlier one: ${records.filter((record) => record.sameAs !== undefined).length}`,
    `by source: ${sources.join(", ")}`,
    ...againstRuns(records, context),
  ];
}
