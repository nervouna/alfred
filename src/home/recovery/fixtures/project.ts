import { createHash } from "node:crypto";

import { RunSchema, type Bot, type Event, type Message, type Task } from "../../../api/schema.ts";
import type { RunRecord } from "../../../runs.ts";
import { createSnapshot } from "../../archive/index.ts";
import { captureArtifacts, type ArtifactSelection } from "../../artifacts/index.ts";
import type { LegacyFacts } from "../../reconciliation/index.ts";

const at = "2026-12-23T11:00:00Z";
const privateText = "sensitive";
const botId = "editor";
const taskId = "t5w2hf";
const documentId = "f2a5dk";
const first = "a".repeat(40);
const revised = "b".repeat(40);
const undo = "c".repeat(40);
const original = "bots/editor/sensitive.md";
const moved = "bots/editor/moved.md";
const upload = "inbox/sensitive.png";

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function record(id: string, extra: Partial<RunRecord>): RunRecord {
  return {
    id, botId, kind: "task", title: privateText, status: "done", startedAt: at, endedAt: at,
    costUsd: 1, toolCalls: 1, files: [], ...extra,
  };
}

export function project(padding = 0) {
  const parent = record("k7m2qa", {});
  const taskRun = record("e7v5mk", { taskId });
  const revision = record("r2abcy", { kind: "revision", taskId, documentId });
  const pending = record("p5s7hf", {
    kind: "revision", taskId, documentId, status: "queued", endedAt: undefined, costUsd: 0,
  });
  const bot: Bot = {
    id: botId, name: botId, description: privateText, instructions: privateText, tools: [],
    model: "opus", runBudgetUsd: 1, createdAt: at, updatedAt: at,
  };
  const task: Task = {
    id: taskId, botId, title: privateText, brief: privateText, origin: "manual", model: "haiku",
    schedule: { kind: "interval", hours: 1 }, budgetUsd: 1, status: "paused", skips: [],
    createdAt: at, updatedAt: at, lastRunId: taskRun.id, lastRunAt: at,
  };
  const picture = { path: upload, kind: "image" as const };
  const delivery = { documentId, version: first, path: original };
  const table = { path: "bots/editor/sensitive.csv", kind: "file" as const };
  const selection: ArtifactSelection = {
    snapshotId: "project", sourceId: "source",
    documents: [{
      document: {
        id: documentId, botId, taskId, version: undo, title: privateText, path: ".trash/sensitive.md",
        kind: "markdown", createdAt: at, updatedAt: at,
      },
      versions: [
        { version: undo, reason: "undone", undoes: revision.id, at },
        { version: revised, reason: "revised", runId: revision.id, at },
        { version: first, reason: "delivered", runId: taskRun.id, at },
      ],
    }],
    parents: [{ version: undo, parent: revised }, { version: revised, parent: first }, { version: first, parent: null }],
    revisions: [
      delivery, { documentId, version: revised, path: moved }, { documentId, version: undo, path: moved },
    ],
    annotations: [
      {
        id: "x8a99a", documentId, version: undo, target: { kind: "document" }, runId: pending.id,
        state: "submitted", comment: privateText, createdAt: at, updatedAt: at,
      },
      {
        id: "k4m9xq", documentId, version: first, target: { kind: "document" }, runId: revision.id,
        state: "returned", returnReason: "undone", comment: privateText, createdAt: at, updatedAt: at,
      },
    ],
    files: [{ id: "image", path: upload }, { id: "table", botId, path: table.path }],
    attachments: [
      { messageId: "sent", index: 1, botId, file: table },
      { messageId: "sent", index: 0, botId, file: delivery },
      { messageId: "received", index: 0, botId: "alfred", file: picture },
    ],
  };
  const facts: LegacyFacts = {
    records: [parent, taskRun, revision],
    accounts: {
      owner: { totalCostUsd: 3 },
      "bot:editor": {
        totalCostUsd: 3,
        taskDeliveries: [{ runId: taskRun.id, taskId }],
        revisionDeliveries: [{ runId: revision.id, documentId, outcome: "done" }],
      },
    },
    external: [{ at, runId: parent.id, server: privateText, tool: privateText, units: 1, usd: 1, estimated: true }],
  };
  const incoming: Message = {
    id: "received", channel: "wechat", direction: "in", files: [picture], text: privateText, at,
  };
  const outgoing: Message = {
    id: "sent", botId, channel: "app", direction: "out", files: [delivery, table], text: privateText,
    runId: taskRun.id, taskId, at,
  };
  const computer = { botId, computerId: "fixture", computerName: privateText, profile: "observe" as const };
  const question = {
    botId, runId: parent.id, id: "decided",
    questions: [{
      question: privateText, header: privateText, multiSelect: false,
      options: ["yes", "no"].map(label => ({ label, description: "" })),
    }],
  };
  const document = selection.documents[0]!.document;
  const events: Event[] = [
    { id: 0, at, type: "message.created", data: incoming },
    { id: 0, at, type: "computer.access", data: computer },
    { id: 0, at, type: "question.asked", data: question },
    { id: 0, at, type: "question.answered", data: { botId, runId: parent.id, id: question.id, answers: { sensitive: "yes" } } },
    { id: 0, at, type: "question.asked", data: { ...question, id: "open" } },
    { id: 0, at, type: "computer.exec", data: {
      ...computer, runId: parent.id, tool: "job", started: true, jobId: "job", argv: [privateText],
      cut: false, exitCode: null, signal: null, error: null, stoppedBy: null, durationMs: 0, stdoutBytes: 0, stderrBytes: 0,
    } },
    { id: 0, at, type: "run.updated", data: RunSchema.parse(parent) },
    { id: 0, at, type: "run.updated", data: RunSchema.parse({ ...taskRun, status: "running", endedAt: undefined, costUsd: 0 }) },
    { id: 0, at, type: "task.updated", data: task },
    { id: 0, at, type: "document.updated", data: { ...document, path: original, version: first } },
  ];
  for (let i = 0; i < padding; i++) {
    const data = { ...incoming, id: "sensitive/" + i, files: [] };
    events.push({ id: 0, at, type: "message.created", data });
  }
  events.push(
    { id: 0, at, type: "message.created", data: outgoing },
    { id: 0, at, type: "run.updated", data: RunSchema.parse(taskRun) },
    { id: 0, at, type: "document.updated", data: { ...document, path: moved, version: first } },
    { id: 0, at, type: "document.updated", data: { ...document, path: moved, version: revised } },
    { id: 0, at, type: "run.updated", data: RunSchema.parse(revision) },
    { id: 0, at, type: "document.updated", data: { ...document, path: moved } },
    { id: 0, at, type: "annotation.updated", data: selection.annotations[1]! },
    { id: 0, at, type: "annotation.updated", data: selection.annotations[0]! },
    { id: 0, at, type: "run.updated", data: RunSchema.parse(pending) },
    { id: 0, at, type: "document.removed", data: { id: documentId } },
  );
  return { events: structuredClone(events), tasks: [task], bots: [bot], selection, facts };
}

export function reassigned() {
  const source = project();
  const { events, selection, facts, tasks } = source;
  const run = record("g2sd3w", { taskId: "h7sy2v" });
  const task: Task = { ...tasks[0]!, id: run.taskId!, lastRunId: run.id, lastRunAt: at };
  tasks.unshift(task);
  facts.records = [...facts.records, run];
  facts.accounts.owner!.totalCostUsd += run.costUsd;
  const document = selection.documents[0]!.document;
  document.taskId = task.id;
  const file = { documentId, version: undo, path: moved, kind: "file" as const };
  selection.attachments.push({ botId, messageId: "again", index: 0, file });
  const revision = facts.records[2]!;
  const queued = RunSchema.parse({ ...revision, status: "queued", endedAt: undefined, costUsd: 0 });
  const submitted = { ...selection.annotations[1]!, state: "submitted" as const, returnReason: undefined };
  const pending = events[18];
  if (pending?.type !== "run.updated") throw new Error("Missing pending revision");
  pending.data.taskId = task.id;
  events.splice(17, 0,
    { id: 0, at, type: "run.updated", data: RunSchema.parse({ ...run, status: "running", endedAt: undefined, costUsd: 0 }) },
    { id: 0, at, type: "task.updated", data: task },
    { id: 0, at, type: "document.updated", data: { ...document, path: moved } },
    { id: 0, at, type: "message.created", data: {
      id: "again", botId, at, direction: "out", channel: "app", runId: run.id, taskId: task.id, files: [file], text: "",
    } },
    { id: 0, at, type: "run.updated", data: RunSchema.parse(run) },
  );
  events.splice(13, 0,
    { id: 0, at, type: "annotation.updated", data: submitted },
    { id: 0, at, type: "run.updated", data: queued },
  );
  return source;
}

export async function capture({ events, tasks, bots, selection, facts }: ReturnType<typeof project>, draft = "sensitive draft") {
  const lines = events.map((event, index) => JSON.stringify({ ...event, id: index + 1 }) + "\n");
  const history = createSnapshot({
    snapshotId: "project", highWaterMark: events.length,
    files: {
      "events/events.jsonl": Buffer.from(lines.join("")),
      "workbench/tasks.json": Buffer.from(JSON.stringify({ tasks, timeZone: "UTC" })),
      "workbench/bots.json": Buffer.from(JSON.stringify({ bots })),
    },
  });
  const artifacts = await captureArtifacts(selection, {
    identity: async () => selection.sourceId,
    parent: async version => selection.parents.find(entry => entry.version === version)!.parent,
    show: async (_, version) => Buffer.from(version === revised ? "sensitive revision" : draft),
    current: async path => Buffer.from("sensitive current " + path),
  });
  const receipts = Buffer.from(JSON.stringify(facts));
  const pinned = {
    history: structuredClone(history.manifest), sourceId: selection.sourceId,
    artifactsSha256: artifacts.sha256, receiptsSha256: digest(receipts),
  };
  return { history, artifacts, receipts, pinned };
}
