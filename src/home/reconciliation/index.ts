import { z } from "zod";

import type { RevisionDelivery, TaskDelivery } from "../../agent/state.ts";
import { BotIdSchema, DEFAULT_BOT_ID, RunSchema } from "../../api/schema.ts";
import type { ExternalSpend } from "../../spend.ts";
import { amount, spend, sum, usd, type Counters } from "./amounts.ts";
import { inspectRuns, type Archive, type Issue, type Receipts } from "./runs.ts";

interface Account extends Counters {
  taskDeliveries?: readonly Pick<TaskDelivery, "runId" | "taskId">[];
  revisionDeliveries?: readonly Pick<RevisionDelivery, "runId" | "documentId" | "outcome">[];
}

export interface LegacyFacts extends Receipts {
  accounts: Readonly<Record<string, Account>>;
  external: readonly ExternalSpend[];
}

const id = RunSchema.shape.id;
const archived = z.object({
  bots: z.array(z.object({ id: BotIdSchema })),
  tasks: z.array(z.object({ id, botId: BotIdSchema.optional(), lastRunId: id.optional() })),
  runs: z.array(z.object({
    botId: BotIdSchema, runId: id, status: z.enum(["terminal", "unverified"]),
    events: z.array(z.object({ id: z.int().positive(), type: z.literal("run.updated"), data: RunSchema })),
  })),
  executions: z.array(z.object({
    status: z.enum(["exit-recorded", "unverified"]),
    events: z.array(z.object({
      id: z.int().positive(), type: z.literal("computer.exec"),
      data: z.object({ botId: BotIdSchema, runId: id.optional() }),
    })).nonempty(),
  })),
});
const taskNote = z.object({ runId: id, taskId: id });
const revisionNote = z.object({ runId: id, documentId: id, outcome: z.enum(["done", "stopped", "failed"]) });
const externalRow = z.object({
  at: z.iso.datetime(), runId: id, server: z.string().min(1), tool: z.string().min(1), units: amount,
  estimated: z.literal(true), usd: amount, reserveUsd: amount.optional(), role: z.string().optional(),
});

type Runs = Map<string, ReturnType<typeof inspectRuns>["runs"][number]>;
type Delivery = (z.infer<typeof taskNote> | z.infer<typeof revisionNote>) & { botId: string; position: number };

function deliveries(accounts: LegacyFacts["accounts"], bots: Set<string>, runs: Runs, issues: Issue[]) {
  const result: Delivery[] = [];
  for (const [key, account] of Object.entries(accounts)) {
    const botId = key === "owner" ? DEFAULT_BOT_ID : key.slice(4);
    if (!bots.has(botId) || (key !== "owner" && (!key.startsWith("bot:") || botId === DEFAULT_BOT_ID)) || !account) {
      issues.push({ code: "account" });
      continue;
    }
    if (!amount.safeParse(account.totalCostUsd).success) issues.push({ code: "account" });
    for (const kind of ["task", "revision"] as const) {
      const items = kind === "task" ? account.taskDeliveries : account.revisionDeliveries;
      if (items === undefined) continue;
      if (!Array.isArray(items)) {
        issues.push({ code: "delivery" });
        continue;
      }
      const schema = kind === "task" ? taskNote : revisionNote;
      for (const [i, item] of items.entries()) {
        const position = i + 1;
        const note = schema.safeParse(item).data;
        if (!note) {
          issues.push({ code: "delivery", position });
          continue;
        }
        result.push({ ...note, botId, position });
        const run = runs.get(note.runId);
        const aligned = "taskId" in note
          ? run?.taskId === note.taskId && run.status === "done" && !run.quiet
          : run?.documentId === note.documentId && run.status === note.outcome;
        if (!aligned || run?.botId !== botId || run.kind !== kind || run.outcome !== "matched") {
          issues.push({ code: "delivery", position, runId: note.runId });
        }
      }
    }
  }
  return result;
}

function externalSpend(rows: LegacyFacts["external"], runs: Runs, issues: Issue[]) {
  const values: number[] = [];
  const entries = Array.from(rows, (row, i) => {
    const position = i + 1;
    const data = externalRow.safeParse(row).data;
    const runId = id.safeParse(row?.runId).data;
    const run = runId ? runs.get(runId) : undefined;
    const botId = run?.outcome === "matched" ? run.botId : undefined;
    let status = "unknown";
    if (data && botId && (data.reserveUsd === undefined || data.usd === data.reserveUsd)) {
      status = data.reserveUsd === undefined ? "estimated" : "reserved";
      values.push(data.usd);
    } else {
      issues.push({ code: "external", position, runId });
    }
    return { position, runId, botId, status, usd: usd(row?.usd), reserveUsd: usd(row?.reserveUsd) };
  });
  const knownUsd = sum(values);
  return { entries, knownUsd, totalUsd: values.length === rows.length ? knownUsd : null };
}

export function reconcileLegacy(archive: Archive, facts: LegacyFacts) {
  if (!archived.safeParse(archive).success || !Array.isArray(facts?.records) || !Array.isArray(facts.external) ||
    (facts.files !== undefined && !Array.isArray(facts.files)) || !facts.accounts ||
    typeof facts.accounts !== "object" || Array.isArray(facts.accounts)) {
    throw new Error("Invalid reconciliation input");
  }
  const issues: Issue[] = [];
  const { runs, charges, bots } = inspectRuns(archive, facts, issues);
  const accounting = spend(charges, issues.length === 0, facts.accounts.owner, archive.timeZone);
  if (!Object.hasOwn(facts.accounts, "owner")) issues.push({ code: "account" });
  const byId = new Map(runs.map(run => [run.runId, run]));
  const unverifiedExecutions = [];
  for (const execution of archive.executions) {
    const data = execution.events[0]?.data;
    if (!data || execution.status !== "unverified") continue;
    unverifiedExecutions.push({ botId: data.botId, runId: data.runId, eventIds: execution.events.map(e => e.id) });
  }
  return {
    runs, unverifiedExecutions,
    ...accounting,
    external: externalSpend(facts.external, byId, issues),
    deliveries: deliveries(facts.accounts, bots, byId, issues),
    issues,
  };
}
