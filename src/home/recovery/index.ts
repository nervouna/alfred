import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { DEFAULT_BOT_ID, RunSchema, type Annotation, type Document, type FileRef, type Message, type Task } from "../../api/schema.ts";
import { readArchive, type ArchiveSnapshot } from "../archive/index.ts";
import { openArtifacts, type ArtifactManifest } from "../artifacts/index.ts";
import { reconcileLegacy, type LegacyFacts } from "../reconciliation/index.ts";

export interface RecoverySelection {
  history: ArchiveSnapshot["manifest"];
  sourceId: string;
  artifactsSha256: string;
  receiptsSha256: string;
}

type History = ReturnType<typeof readArchive>;
type Receipts = ReturnType<typeof reconcileLegacy>;
type Receipt = Receipts["runs"][number];

const amount = z.number().nonnegative();
const external = z.strictObject({
  at: z.iso.datetime(), runId: RunSchema.shape.id, server: z.string().min(1), tool: z.string().min(1),
  units: amount, usd: amount, estimated: z.literal(true), reserveUsd: amount.optional(), role: z.string().optional(),
}).refine(row => row.reserveUsd === undefined || row.reserveUsd === row.usd);

function requireMatch(matches: unknown): asserts matches {
  if (!matches) throw new Error("Inconsistent project");
}

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readHistory(directory: string, expected: RecoverySelection["history"]) {
  const path = join(directory, "history.sqlite");
  const file = lstatSync(path);
  requireMatch(file.isFile() && file.nlink === 1 && file.uid === process.getuid?.());
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const archive = readArchive(db, expected.snapshotId);
    requireMatch(isDeepStrictEqual(archive.snapshot.manifest, expected));
    return archive;
  } finally {
    db.close();
  }
}

function readFacts(input: Uint8Array, expected: string): LegacyFacts {
  requireMatch(input instanceof Uint8Array && !(input.buffer instanceof SharedArrayBuffer));
  const bytes = Buffer.from(input);
  requireMatch(digest(bytes) === expected);
  const facts = JSON.parse(bytes.toString("utf8"));
  requireMatch(Buffer.from(JSON.stringify(facts)).equals(bytes));
  requireMatch(z.array(external).safeParse(facts?.external).success);
  return facts;
}

function slot(botId: string, messageId: string, index: number) {
  return JSON.stringify([botId, messageId, index]);
}

function attachments(manifest: ArtifactManifest) {
  const remaining = new Map<string, FileRef>();
  for (const { botId, messageId, index, file } of manifest.attachments) {
    const key = slot(botId ?? DEFAULT_BOT_ID, messageId, index);
    requireMatch(!remaining.has(key));
    remaining.set(key, file);
  }
  const revisions = new Map(manifest.revisions.map(r => [r.documentId + r.version, r]));
  const files = new Map(manifest.files.map(f => [f.path, f]));

  function resolve(message: Message) {
    return message.files.map((file, index) => {
      const key = slot(message.botId ?? DEFAULT_BOT_ID, message.id, index);
      requireMatch(isDeepStrictEqual(remaining.get(key), file));
      remaining.delete(key);
      const entry = file.documentId ? revisions.get(file.documentId + file.version) : files.get(file.path);
      requireMatch(entry && entry.path === file.path);
      return entry.blob.sha256;
    });
  }

  return { resolve, remaining, revisions };
}

function evidence(run: Receipt, history: History["runs"][number] | undefined, facts: LegacyFacts) {
  const [charge] = run.records.map(position => facts.records[position - 1]);
  const [file] = run.files.map(position => facts.files?.[position - 1]?.file);
  const last = charge ?? file ?? history?.events.at(-1)?.data;
  return { charge, file, history, last };
}

function checkChild(parent: Receipt | undefined, child: Receipt, sources: ReturnType<typeof evidence>) {
  requireMatch(parent && (parent.kind === "task" || !parent.kind) && !parent.taskId);
  requireMatch(parent.botId === (child.askedBy ?? child.botId));
  requireMatch((child.kind === "subagent" || child.kind === "ask") && child.files.length <= 1 && child.records.length <= 1);
  const { charge, file, history, last } = sources;
  if (charge && file) {
    const { steps: _steps, updatedAt: _updatedAt, ...record } = file;
    requireMatch(isDeepStrictEqual(record, charge));
  }
  const events = history?.events ?? [];
  requireMatch(last && (!charge || last.endedAt));
  for (const data of [last, ...events.map(event => event.data)]) {
    requireMatch(data.id === child.runId && (data.botId ?? DEFAULT_BOT_ID) === child.botId);
    requireMatch(data.kind === child.kind && data.parentRunId === parent.runId && data.askedBy === child.askedBy);
    requireMatch(!data.taskId && !data.documentId && !data.quietNote && data.costUsd >= 0);
    const active = data.status === "queued" || data.status === "running";
    requireMatch(active === !data.endedAt);
    if (data.status === "queued") continue;
    requireMatch(data.startedAt === last.startedAt && last.status !== "queued");
    if (!data.endedAt) continue;
    requireMatch(Date.parse(data.endedAt) >= Date.parse(data.startedAt));
    requireMatch(data.endedAt === last.endedAt && data.status === last.status);
    requireMatch(data.costUsd === last.costUsd && data.model === last.model);
  }
  requireMatch(!events.some(event => event.data.endedAt) || history?.status === "terminal");
}

const decimalPlaces = -Math.floor(Math.log10(Number.MIN_VALUE));

function costUnits(value: number) {
  const [coefficient = "", exponent = "0"] = value.toExponential().split("e");
  const digits = coefficient.replace(".", "");
  const scale = decimalPlaces + Number(exponent) - (digits.length - 1);
  return BigInt(digits) * 10n ** BigInt(scale);
}

function checkReceipts(archive: History, facts: LegacyFacts, receipts: Receipts, runs: Map<string, Receipt>) {
  const histories = new Map(archive.runs.map(history => [history.runId, history]));
  const parentIssues = new Set(receipts.issues.filter(issue => issue.code === "parent").map(issue => issue.runId));
  for (const issue of receipts.issues) {
    if (issue.code === "incomplete" || issue.code === "external") continue;
    requireMatch(issue.runId);
    if (issue.code === "delivery") continue;
    if (issue.code === "conflict" && parentIssues.has(issue.runId)) continue;
    requireMatch(issue.code === "parent");
    const child = runs.get(issue.runId);
    requireMatch(child?.parentRunId && child.botId);
    const parent = runs.get(child.parentRunId);
    requireMatch(parent && !parent.records.length && parent.outcome === "unverified");
  }
  const starts = new Map<string, number>();
  const costs = new Map<string, bigint>();
  const helperCosts = new Map<string, bigint>();
  for (const run of runs.values()) {
    const sources = evidence(run, histories.get(run.runId), facts);
    const { last } = sources;
    if (!last) continue;
    if (last.status !== "queued") starts.set(run.runId, Date.parse(last.startedAt));
    if (last.endedAt) costs.set(run.runId, costUnits(last.costUsd));
    if (!run.parentRunId) continue;
    checkChild(runs.get(run.parentRunId), run, sources);
    if (run.kind !== "subagent" || !last.endedAt) continue;
    const total = helperCosts.get(run.parentRunId) ?? 0n;
    helperCosts.set(run.parentRunId, total + costUnits(last.costUsd));
  }
  for (const [runId, helpers] of helperCosts) {
    const cost = costs.get(runId);
    if (cost !== undefined) requireMatch(helpers <= cost);
  }
  return starts;
}

function checkWork(archive: History, manifest: ArtifactManifest, receipts: Receipts, facts: LegacyFacts) {
  const bots = new Set([DEFAULT_BOT_ID, ...archive.bots.map(bot => bot.id)]);
  const tasks = new Map(archive.tasks.map(task => [task.id, task]));
  const runs = new Map(receipts.runs.map(run => [run.runId, run]));
  const documents = new Map(manifest.documents.map(entry => [entry.document.id, entry.document]));
  const annotations = new Map(manifest.annotations.map(item => [item.id, item]));

  function owner({ botId = DEFAULT_BOT_ID, taskId }: { botId?: string; taskId?: string }) {
    requireMatch(bots.has(botId));
    if (taskId) {
      const task = tasks.get(taskId);
      requireMatch(task && (task.botId ?? DEFAULT_BOT_ID) === botId);
    }
    return botId;
  }

  const starts = checkReceipts(archive, facts, receipts, runs);
  for (const task of archive.tasks) {
    owner(task);
    if (!task.lastRunId || !task.lastRunAt) continue;
    const start = starts.get(task.lastRunId);
    if (start !== undefined) requireMatch(Date.parse(task.lastRunAt) === start);
  }
  for (const file of manifest.files) owner(file);
  for (const run of runs.values()) {
    requireMatch(run.botId && bots.has(run.botId));
    if (run.kind !== "revision") continue;
    const document = documents.get(run.documentId!);
    requireMatch(document && owner(document) === run.botId);
  }
  const noted = new Set<string>();
  for (const delivery of receipts.deliveries) {
    requireMatch(!noted.has(delivery.runId));
    noted.add(delivery.runId);
    const run = runs.get(delivery.runId);
    requireMatch(run && run.botId === delivery.botId);
    if ("documentId" in delivery) {
      requireMatch(run.documentId === delivery.documentId && run.status === delivery.outcome);
    } else {
      requireMatch(run.kind === "task" && run.taskId === delivery.taskId && run.status === "done" && !run.quiet);
    }
  }
  const deliveryTasks = new Map<string, string | undefined>();
  for (const { document, versions } of manifest.documents) {
    const botId = owner(document);
    for (const { reason, runId, version } of versions) {
      if (!runId) continue;
      const run = runs.get(runId);
      requireMatch(run && run.botId === botId);
      if (reason === "revised") requireMatch(run.documentId === document.id);
      if (reason === "delivered") {
        requireMatch(run.documentId !== document.id && run.kind !== "ask" && run.kind !== "subagent");
        if (run.taskId || (run.kind && version === versions.at(-1)!.version)) {
          deliveryTasks.set(document.id + version, run.taskId);
        }
      }
    }
  }
  const pending = new Map<string, string>();
  const batches = new Map<string, string>();
  for (const annotation of annotations.values()) {
    const run = runs.get(annotation.runId);
    requireMatch(run && run.documentId === annotation.documentId);
    const version = batches.get(run.runId);
    requireMatch(!version || version === annotation.version);
    batches.set(run.runId, annotation.version);
    if (run.status === "queued") requireMatch(annotation.state === "submitted");
    if (annotation.state !== "submitted") continue;
    requireMatch(run.status === "queued" || run.status === "running");
    const previous = pending.get(annotation.documentId);
    requireMatch(!previous || previous === annotation.runId);
    pending.set(annotation.documentId, annotation.runId);
  }
  for (const run of runs.values()) {
    if (run.kind !== "revision" || (run.status !== "queued" && run.status !== "running")) continue;
    requireMatch(batches.has(run.runId));
  }

  return { tasks, runs, documents, annotations, batches, deliveryTasks, owner };
}

function checkAnnotation(previous: Annotation | undefined, update: Annotation, selected: Annotation | undefined) {
  requireMatch(selected && selected.documentId === update.documentId && selected.version === update.version);
  requireMatch(selected.runId === update.runId && selected.createdAt === update.createdAt);
  requireMatch(selected.comment === update.comment && isDeepStrictEqual(selected.target, update.target));
  if (!previous || previous.state === "submitted") return;
  requireMatch(previous.reply === update.reply);
  const unchanged = previous.state === update.state && previous.returnReason === update.returnReason;
  requireMatch(unchanged || update.returnReason === "undone");
}

function checkLinks(archive: History, manifest: ArtifactManifest, receipts: Receipts, facts: LegacyFacts) {
  const { tasks, runs, documents, annotations, batches, deliveryTasks, owner } = checkWork(archive, manifest, receipts, facts);
  const links = attachments(manifest);
  const newestFirst = new Map(manifest.parents.map(({ version }, index) => [version, index]));
  const positions = new Map<string, number>();
  const latestDocuments = new Map<string, Document>();
  const removed = new Set<string>();
  const latestAnnotations = new Map<string, Annotation>();
  const latestTasks = new Map<string, Task>();
  const submissions = new Set<string>();
  const posted = new Set<string>();
  const callers = new Set(receipts.runs.map(run => run.parentRunId));
  const terminalEvents = new Map<string, number>();
  for (const run of archive.runs) {
    if (run.status === "terminal") terminalEvents.set(run.runId, run.events.at(-1)!.id);
  }
  const assignments = new Map<string, Set<string | undefined>>();

  function checkOrder(documentId: string, version: string) {
    const position = newestFirst.get(version);
    const previous = positions.get(documentId);
    requireMatch(position !== undefined && (previous === undefined || previous >= position));
    positions.set(documentId, position);
  }

  function checkSubmission(runId: string, documentId: string) {
    requireMatch(!removed.has(documentId));
    const document = latestDocuments.get(documentId);
    if (!document) return;
    requireMatch(!document.path.startsWith(".trash/"));
    requireMatch(document.taskId === runs.get(runId)?.taskId);
    requireMatch(!batches.has(runId) || batches.get(runId) === document.version);
    submissions.add(runId);
  }

  function checkRevisionPost(run: Receipt, message: Message, eventId: number) {
    const end = terminalEvents.get(run.runId);
    const primary = message.files.some(file => file.documentId === run.documentId);
    if (!primary && (end === undefined || eventId < end)) return;
    requireMatch(end === undefined || end < eventId);
    requireMatch(run.status === "done" || run.status === "failed" || run.status === "stopped");
    requireMatch(!message.files.length || (message.files.length === 1 && primary));
    if (message.error !== undefined) return;
    const documentId = run.documentId!;
    const document = latestDocuments.get(documentId) ?? documents.get(documentId)!;
    requireMatch(primary || removed.has(documentId) || document.path.startsWith(".trash/"));
    requireMatch(!posted.has(run.runId));
    posted.add(run.runId);
  }

  const messages = [];
  for (let after = 0; after < archive.snapshot.manifest.highWaterMark; after += 1000) {
    for (const { type, data, id } of archive.history(after, 1000)) {
      if (type === "message.created") {
        const botId = owner(data);
        const run = data.runId && runs.get(data.runId);
        if (data.runId && data.taskId) requireMatch(!callers.has(data.runId));
        if (run && run.kind) {
          requireMatch(run.botId === botId && run.taskId === data.taskId);
          if (data.direction === "out" && data.error === undefined) {
            requireMatch(!run.quiet && run.kind !== "ask" && run.kind !== "subagent");
          }
          if (run.kind === "revision") checkRevisionPost(run, data, id);
        }
        for (const file of data.files) {
          if (!file.documentId) continue;
          requireMatch(!removed.has(file.documentId));
          checkOrder(file.documentId, file.version!);
          const current = latestDocuments.get(file.documentId);
          if (!current) continue;
          requireMatch(current.version === file.version && current.path === file.path);
          if (data.taskId && run && file.documentId !== run.documentId) requireMatch(current.taskId === data.taskId);
        }
        messages.push({ eventId: id, botId, attachments: links.resolve(data) });
      } else if (type === "document.updated") {
        const document = documents.get(data.id);
        requireMatch(document && owner(document) === owner(data) && document.createdAt === data.createdAt);
        const key = data.id + data.version;
        requireMatch(links.revisions.has(key));
        checkOrder(data.id, data.version);
        if (!assignments.has(key) && deliveryTasks.has(key)) requireMatch(deliveryTasks.get(key) === data.taskId);
        const assigned = assignments.get(key) ?? new Set<string | undefined>();
        assigned.add(data.taskId);
        assignments.set(key, assigned);
        latestDocuments.set(data.id, data);
        if (data.path.startsWith(".trash/")) removed.add(data.id);
        else removed.delete(data.id);
      } else if (type === "document.removed") {
        requireMatch(documents.has(data.id));
        removed.add(data.id);
      } else if (type === "annotation.updated") {
        checkAnnotation(latestAnnotations.get(data.id), data, annotations.get(data.id));
        if (data.state === "submitted") checkSubmission(data.runId, data.documentId);
        latestAnnotations.set(data.id, data);
      } else if (type === "run.updated" && data.kind === "revision" && data.status === "queued") {
        checkSubmission(data.id, data.documentId!);
      } else if (type === "task.updated") {
        const task = tasks.get(data.id);
        requireMatch(task && owner(task) === owner(data) && task.createdAt === data.createdAt);
        latestTasks.set(data.id, data);
      }
    }
  }

  requireMatch(!links.remaining.size);
  for (const [id, last] of latestTasks) {
    const task = tasks.get(id)!;
    requireMatch(isDeepStrictEqual({ ...last, botId: owner(last) }, { ...task, botId: owner(task) }));
  }
  for (const [runId, version] of batches) {
    if (submissions.has(runId)) continue;
    const run = runs.get(runId)!;
    const assigned = assignments.get(run.documentId! + version);
    if (assigned) requireMatch(assigned.has(run.taskId));
  }
  for (const [id, last] of latestAnnotations) requireMatch(isDeepStrictEqual(last, annotations.get(id)));
  for (const id of removed) requireMatch(documents.get(id)!.path.startsWith(".trash/"));
  for (const [id, last] of latestDocuments) {
    const document = documents.get(id)!;
    requireMatch(last.version === document.version && last.taskId === document.taskId && last.title === document.title);
    if (removed.has(id)) continue;
    requireMatch(last.path === document.path && last.kind === document.kind && last.updatedAt === document.updatedAt);
  }
  return messages;
}

export function checkRecovery(directory: string, pinned: RecoverySelection, serializedFacts: Uint8Array) {
  try {
    const facts = readFacts(serializedFacts, pinned.receiptsSha256);
    const { manifest, read } = openArtifacts(join(directory, "artifacts"), pinned.artifactsSha256);
    requireMatch(manifest.sourceId === pinned.sourceId && manifest.snapshotId === pinned.history.snapshotId);
    const archive = readHistory(directory, pinned.history);
    const receipts = reconcileLegacy(archive, facts);
    const messages = checkLinks(archive, manifest, receipts, facts);
    const digests = new Set(manifest.documents.map(entry => entry.current.sha256));
    for (const { blob } of manifest.revisions) digests.add(blob.sha256);
    for (const { blob } of manifest.files) digests.add(blob.sha256);
    for (const sha256 of digests) requireMatch(digest(read(sha256)) === sha256);

    const tasks = archive.tasks.map(({ id, botId = DEFAULT_BOT_ID, status }) => ({ id, botId, status }));
    const documents = manifest.documents.map(({ document, current }) => ({
      id: document.id, botId: document.botId ?? DEFAULT_BOT_ID, version: document.version,
      trashed: document.path.startsWith(".trash/"), sha256: current.sha256,
    }));
    const annotations = manifest.annotations.map(({ id, documentId, runId, state }) => ({ id, documentId, runId, state }));
    const decisions = archive.questions.map(({ events, status }) => {
      const { botId = DEFAULT_BOT_ID, runId } = events[0]!.data;
      return { botId, runId, eventIds: events.map(event => event.id), status };
    });
    return { messages, tasks, documents, annotations, decisions, receipts };
  } catch {
    throw new Error("Invalid recovery inputs");
  }
}
