import fs from "node:fs";
import path from "node:path";

import { shortCount, splitCost, weightedTokens } from "./agent/cost.ts";
import type { CostSplit } from "./agent/cost.ts";
import { DEFAULT_BOT_ID } from "./api/schema.ts";
import { localDate } from "./files.ts";
import { describeError, log } from "./log.ts";
import { WORKBENCH_STATE_DIR, onRunFinish } from "./runs.ts";
import type { ModelTokens, RunRecord } from "./runs.ts";
import { readJson, writeJson } from "./store.ts";

/** The day's and the month's spend as the caps count them, for the workbench to read; only Alfred writes it. */
export const SPEND_MIRROR_FILE = path.join(WORKBENCH_STATE_DIR, "spend.json");

/** What the file holds: the counters with the local day (YYYY-MM-DD) and month (YYYY-MM) they count. */
export interface SpendMirror {
  day: string;
  dayUsd: number;
  month: string;
  monthUsd: number;
}

export function writeSpendMirror(mirror: SpendMirror, file = SPEND_MIRROR_FILE): void {
  writeJson(file, mirror);
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The spend on `day` and in its month, from the mirror: a counter of another day or month is 0, as the caps read it.
 * A missing file is no spend yet; one that cannot be read or does not fit throws, naming the file.
 */
export function readSpend(day: string, file = SPEND_MIRROR_FILE): { spentTodayUsd: number; spentMonthUsd: number } {
  let raw: unknown;
  try {
    raw = readJson<unknown>(file);
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (raw === undefined) return { spentTodayUsd: 0, spentMonthUsd: 0 };
  const m = raw as Partial<SpendMirror> | null;
  if (typeof m !== "object" || m === null || typeof m.day !== "string" || typeof m.month !== "string" || !isAmount(m.dayUsd) || !isAmount(m.monthUsd)) {
    throw new Error(`${file} does not fit the spend mirror`);
  }
  return { spentTodayUsd: m.day === day ? m.dayUsd : 0, spentMonthUsd: m.month === day.slice(0, 7) ? m.monthUsd : 0 };
}

/** What Alfred spends outside Anthropic, one line per call of a priced external tool; the caps do not count it. */
export const EXTERNAL_SPEND_LOG = path.join(WORKBENCH_STATE_DIR, "external-spend.jsonl");

/** One line of external-spend.jsonl. `usd` is the owner's estimate (the tool's `priceUsd`), never a provider's bill. */
export interface ExternalSpend {
  at: string;
  /** The run the call belongs to; a subagent's call carries the run that started it. */
  runId: string;
  server: string;
  tool: string;
  units: number;
  usd: number;
  estimated: true;
  /** Set when `usd` is what the call had reserved, not what its answer measured: the answer was unreadable, or never came. */
  reserveUsd?: number;
  /** The agent type of the subagent that made the call; absent for the main thread and in lines from before this field. */
  role?: string;
}

/** Appends one entry; false when it could not. A failure is logged and never fails the tool call it records. */
export function appendExternalSpend(entry: ExternalSpend, file = EXTERNAL_SPEND_LOG): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return true;
  } catch (err) {
    log.warn(`appending to the external spend log failed: ${describeError(err)}`);
    return false;
  }
}

function isEntry(v: unknown): v is ExternalSpend {
  const e = v as Partial<ExternalSpend> | null;
  return (
    typeof e === "object" && e !== null && typeof e.at === "string" && typeof e.runId === "string" && typeof e.server === "string" &&
    typeof e.tool === "string" && isAmount(e.units) && isAmount(e.usd) && (e.reserveUsd === undefined || isAmount(e.reserveUsd)) && (e.role === undefined || typeof e.role === "string") &&
    !Number.isNaN(Date.parse(e.at))
  );
}

/** Every entry, oldest first. A missing file is no spend; a line that is cut short or does not fit is skipped. */
export function readExternalSpend(file = EXTERNAL_SPEND_LOG): ExternalSpend[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const entries: ExternalSpend[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isEntry(parsed)) entries.push(parsed);
    } catch {
      // A line cut short by a crash; the rest of the log is still good.
    }
  }
  return entries;
}

/** The external spend of a local month (YYYY-MM), of one server when `server` is given. */
export function externalSpendOfMonth(month: string, file = EXTERNAL_SPEND_LOG, server?: string): number {
  return readExternalSpend(file).reduce((sum, e) => (localDate(new Date(e.at)).startsWith(month) && (server === undefined || e.server === server) ? sum + e.usd : sum), 0);
}

/** What the log holds for `server`: the run's spend and the local month's. Throws when the log cannot be read. */
export function serverSpend(server: string, runId: string, month: string, file = EXTERNAL_SPEND_LOG): { run: number; month: number } {
  let run = 0;
  let inMonth = 0;
  for (const e of readExternalSpend(file)) {
    if (e.server !== server) continue;
    if (e.runId === runId) run += e.usd;
    if (localDate(new Date(e.at)).startsWith(month)) inMonth += e.usd;
  }
  return { run, month: inMonth };
}

/**
 * What a call of a priced external tool has reserved from the moment it is let through until its answer settles it. It is held by
 * the call's `tool_use_id` in the run, so an answer settles its own call and no other. Kept in memory: reservations do not outlive
 * the process, and a run's end settles what is left (`settleRun`).
 */
export interface Reservation {
  runId: string;
  toolUseId: string;
  server: string;
  tool: string;
  /** What the call is assumed to cost at most. */
  usd: number;
  /**
   * What the call also holds for a lookup it may pay for first (the stand-in's account lookup): counted by the caps while the call is
   * under way, never recorded as the call's own entry. When the lookup is sent, its own reservation takes this over (`holdLookup`).
   */
  lookupUsd?: number;
  /** Whether the call is recorded when it ends without an answer: the tool has a price. */
  record: boolean;
  /** Whether the call still waits for the owner's card: it was not let through, and a run's end leaves nothing for it. */
  pending: boolean;
  /** The agent type of the subagent that made the call. */
  role?: string;
  /** The entry of an answer that could not be appended: the reservation stays, and the run's end appends it again. */
  unwritten?: ExternalSpend;
}

const reservations = new Map<string, Reservation[]>();
const MAX_SETTLED_KEPT = 2000;
const settledCalls = new Set<string>();
const callKey = (runId: string, toolUseId: string) => `${runId}\0${toolUseId}`;

export function holdCall(r: Reservation): void {
  const key = callKey(r.runId, r.toolUseId);
  reservations.set(key, [...(reservations.get(key) ?? []), r]);
}

/** The reservation of a call, or undefined when it has none (it was never held, or its run has ended). */
export function reservationOf(runId: string, toolUseId: string): Reservation | undefined {
  return reservations.get(callKey(runId, toolUseId))?.[0];
}

/**
 * Holds `r`, the reservation of a lookup that is about to be sent (x-following.ts), taking over in the same step what one call of the run
 * under way on the same server holds for it (`lookupUsd`): what the caps admitted for that call now holds the lookup, until the lookup is
 * recorded or refused. With no such call, `r` is held on its own. Only reservations with `lookupUsd` change.
 */
export function holdLookup(r: Reservation): void {
  for (const list of reservations.values()) {
    const call = list.find((c) => c.runId === r.runId && c.server === r.server && c.lookupUsd);
    if (call) {
      delete call.lookupUsd;
      break;
    }
  }
  holdCall(r);
}

/** Whether `r` is still held: neither released nor settled by its run's end. */
export function isHeld(r: Reservation): boolean {
  return reservations.get(callKey(r.runId, r.toolUseId))?.includes(r) === true;
}

export function releaseReservation(r: Reservation): void {
  const key = callKey(r.runId, r.toolUseId);
  const rest = (reservations.get(key) ?? []).filter((x) => x !== r);
  if (rest.length) reservations.set(key, rest);
  else reservations.delete(key);
}

/** Whether the call was settled by the end of its run, so that an answer arriving later must add nothing. */
export function settledByRunEnd(runId: string, toolUseId: string): boolean {
  return settledCalls.has(callKey(runId, toolUseId));
}

/** What the calls under way on `server` have reserved: those of one run, or of every run. */
export function heldUsd(server: string, runId?: string): number {
  let sum = 0;
  for (const list of reservations.values()) for (const r of list) if (r.server === server && (runId === undefined || r.runId === runId)) sum += r.usd + (r.lookupUsd ?? 0);
  return sum;
}

/**
 * Ends a reservation whose call has no answer to price: it is recorded at what it had reserved (a call that was let through, of a tool
 * with a price) and released, or kept when the entry cannot be written. A call still waiting for the owner's card leaves nothing.
 */
export function settleReservation(r: Reservation, file = EXTERNAL_SPEND_LOG): void {
  if (!r.pending && (r.record || r.unwritten)) {
    const entry = r.unwritten ?? { at: new Date().toISOString(), runId: r.runId, server: r.server, tool: r.tool, units: 1, usd: r.usd, estimated: true as const, reserveUsd: r.usd, ...(r.role ? { role: r.role } : {}) };
    if (!appendExternalSpend(entry, file)) {
      r.unwritten = entry;
      // What it held for a lookup is not part of the entry: the lookup, when it was sent, has a reservation of its own.
      delete r.lookupUsd;
      return;
    }
  }
  releaseReservation(r);
}

/**
 * The end of a run. A call that was let through and never reported is recorded at what it had reserved, because the provider may have
 * charged it, and its reservation is released, or kept for as long as the process runs when the entry cannot be written: the month's cap
 * must not forget it. A call that still waited for the owner's card leaves nothing. A later answer finds nothing to settle. Every run ends in `RunRecorder.finish`, which calls this for it.
 */
export function settleRun(runId: string, file = EXTERNAL_SPEND_LOG): void {
  for (const [key, list] of [...reservations]) {
    if (!key.startsWith(`${runId}\0`)) continue;
    for (const r of list) settleReservation(r, file);
    settledCalls.add(key);
    if (settledCalls.size > MAX_SETTLED_KEPT) settledCalls.delete(settledCalls.values().next().value as string);
  }
}

onRunFinish((runId) => settleRun(runId));

// Calls per run, for `maxPerRun`: a call is counted when it is let through (so calls in flight count) and given back if it
// fails. A subagent's calls count in the run that started it. Kept in memory: a run does not outlive the process.
const MAX_RUNS_KEPT = 500;
const callCounts = new Map<string, Map<string, number>>();

/** Lets a call of `key` (server and tool) through when the run has made fewer than `max` of them, and counts it. */
export function reserveCall(runId: string, key: string, max: number): boolean {
  let run = callCounts.get(runId);
  if (!run) {
    run = new Map();
    callCounts.set(runId, run);
    if (callCounts.size > MAX_RUNS_KEPT) callCounts.delete(callCounts.keys().next().value as string);
  }
  const n = run.get(key) ?? 0;
  if (n >= max) return false;
  run.set(key, n + 1);
  return true;
}

/** Gives back a call that failed. */
export function releaseCall(runId: string, key: string): void {
  const run = callCounts.get(runId);
  const n = run?.get(key) ?? 0;
  if (n > 0) run?.set(key, n - 1);
}

export type SpendGroup = "day" | "kind" | "model" | "role" | "task" | "server" | "bot" | "run";
export const SPEND_GROUPS = ["day", "kind", "model", "role", "task", "server", "bot", "run"] as const satisfies readonly SpendGroup[];

/** A run's row in the `run` grouping: what to know about the run without opening it. */
export interface RunInfo {
  id: string;
  day: string;
  kind: string;
  bot?: string;
  model?: string;
  taskId?: string;
}

/**
 * The tokens of the runs in a row. A run whose record has none (older records, a run that could not tell, a cost with no tokens
 * at all) is unknown, not zero: it is in the row's run count but not in `known`, and in none of the numbers below.
 */
export interface RowTokens {
  /** How many of the row's runs have tokens. */
  known: number;
  input: number;
  output: number;
  /** Inside `output`; present when at least one run reported it. */
  thinking?: number;
  cacheRead: number;
  cacheWrite: number;
  webSearches: number;
  /** What the cost of the known runs was spent on: a model's recorded cost split over its classes by weight, web searches included. */
  share: CostSplit;
  /** The cost that `share` splits: that of the models whose tokens are known and whose cost could be split. */
  splitUsd: number;
}

export interface SpendRow {
  key: string;
  usd: number;
  /** Run records, or calls of external tools. */
  count: number;
  /** Run records only. */
  tokens?: RowTokens;
  /** A task's title as its latest run in the period recorded it, on one line and quoted (see quotedTitle). Chat runs have none. */
  title?: string;
  /** The `run` grouping: what the run is. */
  run?: RunInfo;
  /** The last row of the `run` grouping: how many runs it sums. */
  other?: number;
}

export interface SpendReport {
  /** The period, local dates, both ends included. */
  from: string;
  to: string;
  groupBy: SpendGroup;
  /** What the caps count: Anthropic usage as the run records hold it. */
  runRecords: { totalUsd: number; runs: number; tokens: RowTokens; rows: SpendRow[] };
  /** The owner's estimates for external tools: not in the caps, not in the run records. */
  external: { totalUsd: number; calls: number; rows: SpendRow[]; caps: MonthlyCap[] };
}

/** A server's monthly cap and what the local month of `now` has used of it, whatever period the report covers. */
export interface MonthlyCap {
  server: string;
  capUsd: number;
  usedUsd: number;
}

const CHAT = "chat";
const MAIN = "(main thread)";
/** The role of what a shadow run booked as auto mode's local fallback classifier (RunRecord.classifier). */
export const CLASSIFIER_ROLE = "classifier";
const NONE = "(none)";
const UNKNOWN_RUN = "(unknown run)";
/** The `run` grouping lists this many runs, the most expensive first, and one row that sums the rest. */
const RUN_ROWS = 20;
const TITLE_CHARS = 60;

/** What a part of a row is made of: the tokens of a run per model (undefined when unknown) and what each of its models cost. */
interface Part {
  tokens?: Map<string, ModelTokens>;
  costs: Record<string, number>;
  /** What the whole part cost. */
  usd: number;
}

const emptySplit = (): CostSplit => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearch: 0 });
const emptyTokens = (): RowTokens => ({ known: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0, share: emptySplit(), splitUsd: 0 });

/** A record's tokens, or undefined when it does not know them: none recorded, or none for a run that cost something. */
function knownTokens(r: RunRecord): Record<string, ModelTokens> | undefined {
  const tokens = r.modelTokens;
  if (!tokens) return undefined;
  return Object.keys(tokens).length === 0 && r.costUsd > 0 ? undefined : tokens;
}

/** What each model of a record cost: its `modelCostUsd`, else (a record that has tokens and no per-model cost) its cost over the models of its tokens by weight. */
function costsOf(r: RunRecord): Record<string, number> {
  if (r.modelCostUsd && Object.keys(r.modelCostUsd).length) return r.modelCostUsd;
  const tokens = knownTokens(r);
  const models = Object.keys(tokens ?? {});
  if (!tokens || models.length === 0) return {};
  if (models.length === 1) return { [models[0] as string]: r.costUsd };
  const weights = models.map((m) => weightedTokens(m, tokens[m] as ModelTokens));
  const total = weights.reduce((a, b) => a + b, 0);
  return total > 0 ? Object.fromEntries(models.map((m, i) => [m, (r.costUsd * (weights[i] as number)) / total])) : {};
}

function partOf(r: RunRecord): Part {
  const tokens = knownTokens(r);
  return { tokens: tokens ? new Map(Object.entries(tokens)) : undefined, costs: costsOf(r), usd: r.costUsd };
}

/** What a shadow run booked as the fallback classifier, as a part of its record that the main thread's leaves out; undefined for any other run. */
function classifierPart(r: RunRecord): Part | undefined {
  if (!r.classifier) return undefined;
  const { modelCostUsd, modelTokens } = r.classifier;
  return { tokens: modelTokens ? new Map(Object.entries(modelTokens)) : undefined, costs: modelCostUsd, usd: Object.values(modelCostUsd).reduce((sum, usd) => sum + usd, 0) };
}

/** The part of a record that belongs to one model. Its tokens are unknown when the record has none for that model. */
function modelPart(r: RunRecord, model: string, usd: number): Part {
  const t = knownTokens(r)?.[model];
  return { tokens: t ? new Map([[model, t]]) : undefined, costs: { [model]: usd }, usd };
}

function minus(a: ModelTokens, b: ModelTokens): ModelTokens {
  const take = (x: number, y: number) => Math.max(0, x - y);
  return {
    input: take(a.input, b.input),
    output: take(a.output, b.output),
    cacheRead: take(a.cacheRead, b.cacheRead),
    cacheWrite: take(a.cacheWrite, b.cacheWrite),
    webSearches: take(a.webSearches, b.webSearches),
    ...(a.thinking === undefined ? {} : { thinking: take(a.thinking, b.thinking ?? 0) }),
  };
}

/** A parent's part without the parts of its subagents, which are inside it: per model and class, never below zero. When a subagent cost something and does not know its tokens, what is left of the parent's is unknown too. */
function withoutSubagents(parent: Part, subagents: readonly Part[]): Part {
  const tokens = parent.tokens && subagents.every((s) => s.tokens || s.usd === 0) ? new Map(parent.tokens) : undefined;
  const costs = { ...parent.costs };
  for (const s of subagents) {
    if (!tokens || !s.tokens) continue;
    for (const [model, t] of s.tokens) {
      const had = tokens.get(model);
      if (had) tokens.set(model, minus(had, t));
      if (model in costs) costs[model] = Math.max(0, (costs[model] as number) - (s.costs[model] ?? 0));
    }
  }
  return { tokens, costs, usd: Math.max(0, parent.usd - subagents.reduce((sum, s) => sum + s.usd, 0)) };
}

function addToTokens(row: RowTokens, part: Part): void {
  if (!part.tokens) return;
  row.known += 1;
  for (const [model, t] of part.tokens) {
    row.input += t.input;
    row.output += t.output;
    row.cacheRead += t.cacheRead;
    row.cacheWrite += t.cacheWrite;
    row.webSearches += t.webSearches;
    if (t.thinking !== undefined) row.thinking = (row.thinking ?? 0) + t.thinking;
    const usd = part.costs[model];
    const split = usd === undefined ? undefined : splitCost(model, t, usd);
    if (usd === undefined || !split) continue;
    row.splitUsd += usd;
    for (const k of Object.keys(split) as (keyof CostSplit)[]) row.share[k] += split[k];
  }
}

function mergeTokens(into: RowTokens, from: RowTokens): void {
  into.known += from.known;
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "webSearches", "splitUsd"] as const) into[k] += from[k];
  if (from.thinking !== undefined) into.thinking = (into.thinking ?? 0) + from.thinking;
  for (const k of Object.keys(from.share) as (keyof CostSplit)[]) into.share[k] += from.share[k];
}

function add(rows: Map<string, SpendRow>, key: string, usd: number, part?: Part, extra: Pick<SpendRow, "title" | "run"> = {}): void {
  const row = rows.get(key) ?? { key, usd: 0, count: 0, ...extra };
  row.usd += usd;
  row.count += 1;
  if (part) addToTokens((row.tokens ??= emptyTokens()), part);
  rows.set(key, row);
}

function sorted(rows: Map<string, SpendRow>, byKey: boolean): SpendRow[] {
  return [...rows.values()].sort((a, b) => (byKey ? a.key.localeCompare(b.key) : b.usd - a.usd || a.key.localeCompare(b.key)));
}

/** The most expensive runs of the `run` grouping, and one row that sums the others and says how many. */
function topRuns(rows: SpendRow[]): SpendRow[] {
  if (rows.length <= RUN_ROWS) return rows;
  const rest = rows.slice(RUN_ROWS);
  const other: SpendRow = { key: `(${rest.length} other runs)`, usd: 0, count: 0, other: rest.length };
  for (const r of rest) {
    other.usd += r.usd;
    other.count += r.count;
    if (r.tokens) mergeTokens((other.tokens ??= emptyTokens()), r.tokens);
  }
  return [...rows.slice(0, RUN_ROWS), other];
}

/**
 * A task's title for the report, which a model reads: on one line, with control characters, line separators and
 * text-direction and other invisible format characters taken out, at most 60 characters with its quotes. Only a task's title
 * is ever shown: the title of a chat run is what the owner wrote in that chat, and it stays out of every report.
 */
export function quotedTitle(raw: string): string {
  const line = raw
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll('"', "'");
  const chars = Array.from(line);
  const room = TITLE_CHARS - 2;
  return `"${chars.length > room ? `${chars.slice(0, room - 1).join("")}…` : line}"`;
}

/** A chat run is kind `task` with no `taskId`; the report calls it chat and keeps task for the scheduled tasks' runs. */
function kindOf(r: RunRecord): string {
  return r.kind === "task" && !r.taskId ? CHAT : r.kind;
}

const botOf = (r: RunRecord): string => r.botId ?? DEFAULT_BOT_ID;

/**
 * The spend of the days `from` to `to` (local, inclusive), by `groupBy`, from the run records and the external log, as two
 * separate figures. A background subagent's cost and tokens are inside its parent run's (the SDK's result reports both), so the
 * run records' total is that of the runs that are not subagents. Grouped by role, a subagent's own share is listed under its
 * role and taken off its parent's, which keeps the rest under "(main thread)". Grouped by server, the run records have no
 * rows: servers are an external notion. Grouped by run, the rows are the most expensive runs and one that sums the others.
 */
export function querySpend(
  query: { from: string; to: string; groupBy: SpendGroup },
  runs: readonly RunRecord[],
  external: readonly ExternalSpend[],
  monthlyCaps: readonly { server: string; capUsd: number }[] = [],
  now = new Date(),
): SpendReport {
  const { from, to, groupBy } = query;
  const inPeriod = (iso: string) => {
    const day = localDate(new Date(iso));
    return day >= from && day <= to;
  };
  const records = runs.filter((r) => r.kind !== "subagent" && inPeriod(r.startedAt));
  const byId = new Map(runs.map((r) => [r.id, r]));
  // A task's title as its latest run in the period recorded it. A revision of the task's document has its taskId too, and a title of its own.
  const latest = new Map<string, RunRecord>();
  for (const r of records) {
    if (!r.taskId || r.kind !== "task") continue;
    const had = latest.get(r.taskId);
    if (!had || r.startedAt >= had.startedAt) latest.set(r.taskId, r);
  }
  const titleOf = (taskId: string | undefined): Pick<SpendRow, "title"> => {
    const r = taskId ? latest.get(taskId) : undefined;
    return r ? { title: quotedTitle(r.title) } : {};
  };
  const infoOf = (r: RunRecord): RunInfo => ({
    id: r.id,
    day: localDate(new Date(r.startedAt)),
    kind: kindOf(r),
    bot: botOf(r),
    model: r.model ?? (r.modelCostUsd && Object.keys(r.modelCostUsd).length ? Object.keys(r.modelCostUsd).join(", ") : "(unknown)"),
    ...(r.taskId ? { taskId: r.taskId } : {}),
  });

  const rows = new Map<string, SpendRow>();
  const tokens = emptyTokens();
  let totalUsd = 0;
  for (const r of records) {
    totalUsd += r.costUsd;
    const part = partOf(r);
    addToTokens(tokens, part);
    switch (groupBy) {
      case "day":
        add(rows, localDate(new Date(r.startedAt)), r.costUsd, part);
        break;
      case "kind":
        add(rows, kindOf(r), r.costUsd, part);
        break;
      case "bot":
        add(rows, botOf(r), r.costUsd, part);
        break;
      case "task":
        add(rows, r.taskId ?? NONE, r.costUsd, part, titleOf(r.taskId));
        break;
      case "run":
        add(rows, r.id, r.costUsd, part, { run: infoOf(r), ...titleOf(r.taskId) });
        break;
      case "model": {
        const costed: [string, number][] = r.modelCostUsd && Object.keys(r.modelCostUsd).length ? Object.entries(r.modelCostUsd) : [[r.model ?? "(unknown)", r.costUsd]];
        // A model with tokens and no cost is a row of its own, at no cost: its tokens count.
        const tokenOnly = Object.keys(knownTokens(r) ?? {}).filter((m) => !costed.some(([c]) => c === m));
        for (const [model, usd] of [...costed, ...tokenOnly.map((m): [string, number] => [m, 0])]) add(rows, model, usd, modelPart(r, model, usd));
        break;
      }
      case "role": {
        const subagents = runs.filter((s) => s.kind === "subagent" && s.parentRunId === r.id);
        // The fallback classifier of a shadow run is inside the run's cost like a subagent's, and is listed under its own role.
        const classifier = classifierPart(r);
        const inside = [...subagents.map(partOf), ...(classifier ? [classifier] : [])];
        add(rows, MAIN, Math.max(0, r.costUsd - inside.reduce((sum, s) => sum + s.usd, 0)), withoutSubagents(part, inside));
        for (const s of subagents) add(rows, s.role ?? "(unknown role)", s.costUsd, partOf(s));
        if (classifier) add(rows, CLASSIFIER_ROLE, classifier.usd, classifier);
        break;
      }
      case "server":
        break;
    }
  }

  const calls = external.filter((e) => inPeriod(e.at));
  const outside = new Map<string, SpendRow>();
  let externalUsd = 0;
  for (const e of calls) {
    externalUsd += e.usd;
    const run = byId.get(e.runId);
    switch (groupBy) {
      case "day":
        add(outside, localDate(new Date(e.at)), e.usd);
        break;
      case "server":
        add(outside, e.server, e.usd);
        break;
      case "kind":
        add(outside, run ? kindOf(run) : UNKNOWN_RUN, e.usd);
        break;
      case "bot":
        add(outside, run ? botOf(run) : UNKNOWN_RUN, e.usd);
        break;
      case "task":
        add(outside, run ? (run.taskId ?? NONE) : UNKNOWN_RUN, e.usd, undefined, titleOf(run?.taskId));
        break;
      case "run":
        add(outside, e.runId, e.usd, undefined, { run: run ? infoOf(run) : { id: e.runId, day: localDate(new Date(e.at)), kind: UNKNOWN_RUN }, ...titleOf(run?.taskId) });
        break;
      case "role":
        add(outside, e.role ?? MAIN, e.usd);
        break;
      case "model":
        add(outside, "(external tools have no model)", e.usd);
        break;
    }
  }

  const rowsOf = (map: Map<string, SpendRow>) => (groupBy === "run" ? topRuns(sorted(map, false)) : sorted(map, groupBy === "day"));
  return {
    from,
    to,
    groupBy,
    runRecords: { totalUsd, runs: records.length, tokens, rows: rowsOf(rows) },
    external: {
      totalUsd: externalUsd,
      calls: calls.length,
      rows: rowsOf(outside),
      caps: monthlyCaps.map((c) => ({ ...c, usedUsd: external.filter((e) => e.server === c.server && localDate(new Date(e.at)).startsWith(localDate(now).slice(0, 7))).reduce((sum, e) => sum + e.usd, 0) })),
    },
  };
}

const money = (n: number): string => `$${n.toFixed(n < 1 ? 3 : 2)}`;

/** What the classes of tokens mean, one line each, for the model that explains a report to the owner. */
export const TOKEN_CLASSES = [
  "input: the part of the prompt that was not cached, charged at the model's base price.",
  "output: what the model wrote, its thinking included, at about 5 times the input price.",
  "cache read: the same context read again on the next step of a run, at a small fraction of the input price.",
  "cache write: new context stored so later steps can read it, at about twice the input price: a large one means a session that went on after its cache had expired, or a large prompt.",
];

/** A row's tokens as one line: the counts, then what each class took of the cost; a row that knows nothing of its tokens says only that. */
function tokenLine(t: RowTokens, runs: number): string {
  if (t.known === 0) return "tokens: not recorded";
  const counts = [
    `input ${shortCount(t.input)}`,
    `output ${shortCount(t.output)}${t.thinking === undefined ? "" : ` (of it thinking ${shortCount(t.thinking)}, where reported)`}`,
    `cache read ${shortCount(t.cacheRead)}`,
    `cache write ${shortCount(t.cacheWrite)}`,
    ...(t.webSearches > 0 ? [`web searches ${shortCount(t.webSearches)}`] : []),
  ].join(", ");
  const percent = (usd: number) => `${Math.round((usd / t.splitUsd) * 100)}%`;
  const classes: [string, number][] = [
    ["input", t.share.input],
    ["output", t.share.output],
    ["cache read", t.share.cacheRead],
    ["cache write", t.share.cacheWrite],
    ["web searches", t.share.webSearch],
  ];
  const share =
    t.splitUsd > 0
      ? `; cost of ${money(t.splitUsd)} split: ${classes
          .filter(([, usd]) => usd > 0)
          .map(([name, usd]) => `${name} ${percent(usd)} (${money(usd)})`)
          .join(", ")}`
      : "";
  return `tokens: ${counts}${share}${t.known < runs ? `; known for ${t.known} of ${runs} runs, the others are in no figure here` : ""}`;
}

function rowLabel(r: SpendRow): string {
  const task = r.title === undefined ? "" : ` ${r.title}`;
  if (!r.run) return `${r.key}${task}`;
  const { day, kind, bot, model, taskId } = r.run;
  const facts = [day, kind, ...(bot ? [`bot ${bot}`] : []), ...(model ? [`model ${model}`] : []), ...(taskId ? [`task ${taskId}${task}`] : [])];
  return `${r.key} (${facts.join(", ")})`;
}

/** The report as the agent reads it: the two figures apart, each said to be what it is. */
export function formatSpendReport(report: SpendReport): string {
  const period = report.from === report.to ? report.from : `${report.from} to ${report.to}`;
  const section = (title: string, total: string, rows: SpendRow[], unit: string, totalTokens?: RowTokens, runs = 0): string[] => [
    `${title}: ${total}`,
    ...(totalTokens ? [`  ${tokenLine(totalTokens, runs)}`] : []),
    ...rows.flatMap((r) => [`  ${rowLabel(r)}: ${money(r.usd)} (${r.count} ${unit})`, ...(r.tokens ? [`    ${tokenLine(r.tokens, r.count)}`] : [])]),
  ];
  return [
    `Spend ${period}, grouped by ${report.groupBy}. The two figures are separate: do not add them without saying so.`,
    "Tokens are in the run records only. A run with no recorded tokens is unknown, not zero, and is in none of the token figures. Each cost share splits a model's recorded cost over the classes by their price weight. The classes:",
    ...TOKEN_CLASSES.map((line) => `- ${line}`),
    "",
    ...section(
      "Run records (Anthropic usage, what the daily and monthly caps count; subagents are inside their parent run)",
      `${money(report.runRecords.totalUsd)} over ${report.runRecords.runs} runs`,
      report.runRecords.rows,
      "runs",
      report.runRecords.tokens,
      report.runRecords.runs,
    ),
    "",
    ...section(
      "External tools (the owner's price estimates per call, not in the caps)",
      `${money(report.external.totalUsd)} over ${report.external.calls} calls`,
      report.external.rows,
      "calls",
    ),
    ...report.external.caps.map((c) => `  monthly cap of ${c.server}: ${money(c.usedUsd)} of ${money(c.capUsd)} used this month`),
  ].join("\n");
}

function isDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  return localDate(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) === text;
}

/**
 * The days a question about spend covers: `from` and `to` when both are given; else the month of `date` (or this month) when
 * `period` is "month"; else the day `date`, or today. A string is returned for a request that does not fit.
 */
export function spendPeriod(input: { period?: "day" | "month"; date?: string; from?: string; to?: string }, now = new Date()): { from: string; to: string } | string {
  const { period, date, from, to } = input;
  if (from !== undefined || to !== undefined) {
    if (from === undefined || to === undefined) return "Give both from and to (YYYY-MM-DD), or neither.";
    if (!isDate(from) || !isDate(to)) return "from and to must be dates as YYYY-MM-DD.";
    if (from > to) return "from is after to.";
    return { from, to };
  }
  if (period === "month") {
    const month = date ?? localDate(now).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month) || !isDate(`${month}-01`)) return "For a month, date must be YYYY-MM.";
    const last = new Date(Number(month.slice(0, 4)), Number(month.slice(5)), 0);
    return { from: `${month}-01`, to: localDate(last) };
  }
  const day = date ?? localDate(now);
  if (!isDate(day)) return "For a day, date must be YYYY-MM-DD.";
  return { from: day, to: day };
}
