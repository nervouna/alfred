import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { DEFAULT_BOT_ID, RunSchema, StepSchema, type Run } from "../../api/schema.ts";
import type { RunFile, RunRecord } from "../../runs.ts";
import type { readArchive } from "../archive/index.ts";
import { amount, exceeds, usd } from "./amounts.ts";

export type Archive = Pick<ReturnType<typeof readArchive>, "runs" | "executions" | "bots" | "tasks" | "timeZone">;

export interface Receipts {
  records: readonly RunRecord[];
  files?: readonly { runId: string; file: RunFile }[];
}

export interface Issue {
  code: "record" | "file" | "duplicate-record" | "conflict" | "incomplete" | "task" | "parent" | "delivery" | "account" | "external";
  runId?: string;
  position?: number;
}

const costs = z.record(z.string(), amount);
const recordSchema = RunSchema.and(z.object({
  toolCalls: z.int().nonnegative(),
  costUsd: amount,
  costEstimated: z.boolean().optional(),
  modelCostUsd: costs.optional(),
  classifier: z.object({ modelCostUsd: costs }).optional(),
}));
const timeline = z.object({ updatedAt: z.iso.datetime(), steps: z.array(StepSchema) });

interface Group {
  runId: string;
  bots: Set<string>;
  records: number[];
  files: number[];
  eventIds: number[];
  latest?: Run;
  observed?: number;
  helperCosts: number[];
  receipt?: RunRecord;
  terminal?: Run;
  conflict: boolean;
}

function observeCost(entry: Group, value: unknown) {
  const cost = amount.safeParse(value).data;
  if (cost !== undefined && (entry.observed === undefined || cost > entry.observed)) entry.observed = cost;
}

function compatible(receipt: Run, event: Run) {
  if (receipt.kind !== event.kind || receipt.taskId !== event.taskId || receipt.documentId !== event.documentId ||
      receipt.parentRunId !== event.parentRunId || receipt.askedBy !== event.askedBy) return false;
  if (event.status === "queued") return true;
  if (receipt.startedAt !== event.startedAt) return false;
  if (event.status === "running") return receipt.status !== "queued";
  return receipt.endedAt === event.endedAt && receipt.status === event.status &&
    receipt.costUsd === event.costUsd && receipt.quietNote === event.quietNote && receipt.model === event.model;
}

function consistent(run: Run) {
  const active = run.status === "running" || run.status === "queued";
  if (active !== (run.endedAt === undefined) || run.costUsd < 0) return false;
  if (run.endedAt && Date.parse(run.endedAt) < Date.parse(run.startedAt)) return false;
  if (run.quietNote && (run.status !== "done" || run.kind !== "task" || !run.taskId)) return false;
  if ((run.kind === "revision") !== !!run.documentId) return false;
  if (run.taskId && run.kind !== "task" && run.kind !== "revision") return false;
  return (run.kind === "subagent" || run.kind === "ask") === !!run.parentRunId;
}

export function inspectRuns(archive: Archive, facts: Receipts, issues: Issue[]) {
  const groups = new Map<string, Group>();
  const charges = new Map<string, RunRecord>();
  function group(runId: string) {
    const found = groups.get(runId);
    if (found) return found;
    const entry: Group = {
      runId, bots: new Set(), records: [], files: [], eventIds: [], helperCosts: [], conflict: false,
    };
    groups.set(runId, entry);
    return entry;
  }

  for (const { runId, botId, events, status } of archive.runs) {
    const entry = group(runId);
    entry.bots.add(botId);
    for (const { id, data } of events) {
      entry.eventIds.push(id);
      entry.latest = data;
      observeCost(entry, data.costUsd);
      if (data.id !== runId || (data.botId ?? DEFAULT_BOT_ID) !== botId || !consistent(data)) entry.conflict = true;
      if (data.endedAt && status !== "terminal") entry.conflict = true;
    }
    if (status === "terminal") entry.terminal = events.at(-1)?.data;
  }

  function observe(raw: RunRecord, source: "record" | "file", position: number, fileId?: string) {
    const runId = RunSchema.shape.id.safeParse(raw?.id).data;
    const named = RunSchema.shape.id.safeParse(fileId).data;
    const validFile = source === "record" || (named === runId && timeline.safeParse(raw).success);
    const parsed = recordSchema.safeParse(raw);
    if (!parsed.success || !validFile || !runId) {
      issues.push({ code: source, position, runId });
      if (named) group(named).conflict = true;
      if (runId) group(runId).conflict = true;
    }
    if (!runId) return;
    const entry = group(runId);
    if (source === "record") entry.records.push(position);
    else entry.files.push(position);
    observeCost(entry, raw.costUsd);
    const data = parsed.data;
    if (!data) return;
    entry.bots.add(data.botId ?? DEFAULT_BOT_ID);
    if (!consistent(data)) entry.conflict = true;
    if (entry.latest && !compatible(data, entry.latest)) entry.conflict = true;
    if (entry.receipt && !isDeepStrictEqual(entry.receipt, data)) entry.conflict = true;
    entry.receipt = data;
    if (source !== "record") return;
    if (!data.endedAt) entry.conflict = true;
    const recorded = charges.get(runId);
    if (data.kind !== "subagent" && (!recorded || data.costUsd > recorded.costUsd)) charges.set(runId, data);
  }

  for (const [i, row] of facts.records.entries()) observe(row, "record", i + 1);
  for (const [i, row] of (facts.files ?? []).entries()) observe(row?.file, "file", i + 1, row?.runId);

  const bots = new Set([DEFAULT_BOT_ID, ...archive.bots.map(bot => bot.id)]);
  const tasks = new Map(archive.tasks.map(task => [task.id, task.botId ?? DEFAULT_BOT_ID]));
  for (const task of archive.tasks) {
    if (!task.lastRunId) continue;
    const entry = group(task.lastRunId);
    const last = entry.receipt ?? entry.latest;
    if (last?.kind !== "task" || last.taskId !== task.id || (last.botId ?? DEFAULT_BOT_ID) !== tasks.get(task.id)) {
      issues.push({ code: "task", runId: entry.runId });
      entry.conflict = true;
    }
  }
  for (const { receipt } of groups.values()) {
    if (receipt?.kind === "subagent" && receipt.parentRunId) {
      groups.get(receipt.parentRunId)?.helperCosts.push(receipt.costUsd);
    }
  }
  const runs = Array.from(groups.values(), entry => {
    const { runId, records, files, eventIds, receipt, terminal } = entry;
    const data = receipt ?? entry.latest;
    const botId = entry.bots.size === 1 ? entry.bots.values().next().value : undefined;
    if (!botId || !bots.has(botId) || files.length > 1) entry.conflict = true;
    if (records.length > 1) issues.push({ code: "duplicate-record", runId });
    const record = charges.get(runId);
    if (record && exceeds(entry.helperCosts, record.costUsd)) {
      issues.push({ code: "parent", runId });
      entry.conflict = true;
    }
    if (data?.taskId && tasks.get(data.taskId) !== botId) {
      issues.push({ code: "task", runId });
      entry.conflict = true;
    }
    if (data?.kind === "subagent" || data?.kind === "ask") {
      const parentId = data.parentRunId ?? "";
      const parent = groups.get(parentId);
      const parentRecord = charges.get(parentId);
      const caller = data.askedBy ?? botId;
      if (!parent || parentRecord?.kind !== "task" || parentRecord.taskId ||
        !caller || !parent.bots.has(caller) || parent.bots.size !== 1 || parent === entry) {
        issues.push({ code: "parent", runId });
        entry.conflict = true;
      }
    }
    let outcome = "matched";
    if (entry.conflict) {
      issues.push({ code: "conflict", runId });
      outcome = "mismatch";
    } else if (!terminal || !records.length || terminal.status === "lost") {
      issues.push({ code: "incomplete", runId });
      outcome = "unverified";
    }
    return {
      runId, botId, records, files, eventIds, outcome, status: data?.status, kind: data?.kind,
      taskId: data?.taskId, documentId: data?.documentId, parentRunId: data?.parentRunId, askedBy: data?.askedBy,
      quiet: !!data?.quietNote, estimated: receipt?.costEstimated, observedUsd: usd(entry.observed),
    };
  });
  return { runs, charges: Array.from(charges.values()), bots };
}
