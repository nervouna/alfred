import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { escapeMarkdown } from "../../agent/literal-text.ts";
import { EventSchema, type Event } from "../../api/schema.ts";
import type { ContinuityContext } from "../continuity/records.ts";
import { decodeOperation, type Operation, writeSchemas } from "../operations/records.ts";
import type { Command, readDevices } from "./history.ts";
import { check } from "./selection.ts";

const text = z.string().min(1).max(16_000).refine(value =>
  value.isWellFormed() && !/[\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800\p{Zl}\p{Zp}]/u.test(value) &&
  !/\p{Cc}/u.test(value.replaceAll("\n", ""))
);
const { Intent } = writeSchemas(text);

function recordedCard(intent: Operation["intent"]) {
  const { operationId, botId, profile, grantRevision, call } = intent;
  const { computer, path, content } = call.input;
  const lines = [
    "home / computer_write", "operationId：" + operationId, "botId：" + botId, "profile：" + profile,
    "grantRevision：" + grantRevision, "computer：" + computer, "path：" + path, "append：false",
  ];
  if (content.includes("\n")) {
    lines.push("content：", ...content.split("\n").map(line => "│ " + line));
  } else {
    lines.push("content：" + content);
  }
  const question = lines.map(escapeMarkdown).join("\n");
  check(Array.from(question).length <= 8000);
  return {
    header: "外部操作", question,
    options: [{ label: "确认", description: "" }, { label: "不要", description: "" }],
    multiSelect: false,
  };
}

export function readOperation(
  db: DatabaseSync, command: Command, devices: ReturnType<typeof readDevices>, verified: ContinuityContext["lastVerified"],
) {
  const { events, assignment, state } = command;
  const { submit, answer } = devices;
  const rows = db.prepare("SELECT * FROM operation_writes LIMIT 2").all();
  const id = "write." + assignment.turn;
  const wait = events.find(event => event.kind === "waiting" && event.decisionId === id);
  const resume = events.find(event => event.kind === "resumed" && event.decisionId === id);
  const progress = events.find(event => event.kind === "progress" && event.key === "tool");
  if (!rows.length) {
    check(!wait && !answer && !progress && !verified);
    return;
  }
  check(rows.length === 1);
  const operation = decodeOperation(rows[0]!, Intent, recordedCard);
  const { intent, phase, decision, receipt, card } = operation;
  check(intent.operationId === id && intent.principal === assignment.principal && intent.runId === assignment.turn);
  check(intent.conversationId === assignment.conversation && intent.botId === assignment.bot);
  check(wait?.kind === "waiting" && wait.text === JSON.stringify(card));
  check(!decision || answer);
  check(intent.call.input.computer !== submit && intent.call.input.computer !== answer);
  if (phase === "waiting") check(!answer && !resume && state === "waiting");
  if (phase === "interrupted" || phase === "stopped") check(state === "stopped");
  const outcome = phase === "interrupted" ? "uncertain" : phase;
  if (receipt || outcome === "uncertain") check(resume && decision === "confirm");
  if (state === "done") check(progress);
  if (progress) {
    check(resume && resume.id < progress.id && progress.kind === "progress");
    check(receipt || ["refused", "expired", "declined"].includes(outcome));
    const result = { operationId: id, outcome, bytes: receipt?.bytes ?? 0 };
    check(progress.text === JSON.stringify(result));
    if (verified) {
      check(outcome === "written" && verified.source.at === progress.at);
      check(verified.text === JSON.stringify({ path: intent.call.input.path, ...result }));
    }
    if (outcome === "written" && state === "done") check(verified);
  } else {
    check(!verified);
  }
  return { ...operation, outcome };
}

export function readGrants(log: string, command: Command, operation?: Operation) {
  check(log.endsWith("\n"));
  const lines = log.slice(0, -1).split("\n");
  check(lines.length <= 128);
  const grants: Extract<Event, { type: "computer.access" }>[] = [];
  let execution;
  const intent = operation?.intent;
  for (const [index, line] of lines.entries()) {
    const event = EventSchema.parse(JSON.parse(line));
    check(event.id === index + 1 && JSON.stringify(event) === line);
    check(event.type === "computer.access" || event.type === "computer.exec");
    check(event.data.botId === command.assignment.bot);
    if (intent) check(event.data.computerId === intent.call.input.computer);
    if (event.type === "computer.access") {
      grants.push(event);
      continue;
    }
    check(intent && operation?.decision === "confirm" && !execution && event.id > intent.grantRevision);
    check(["uncertain", "interrupted", "written", "failed"].includes(operation.phase));
    const data = event.data;
    check(data.runId === intent.runId && data.tool === "write" && data.profile === intent.profile);
    check(data.stdinBytes === Buffer.byteLength(intent.call.input.content));
    check(!data.cut && !data.cwd && !data.started && !data.jobId);
    check(isDeepStrictEqual(data.argv, ["sh", "-c", 'cat > "$1"', "sh", intent.call.input.path]));
    const { exitCode, error, signal, stoppedBy, stdinBytes, computerId } = data;
    execution = { id: event.id, at: event.at, exitCode, error, signal, stoppedBy, stdinBytes, computerId, contentsVerified: false };
  }
  check(grants.length > 0);
  if (intent) {
    const grant = grants.find(entry => entry.id === intent.grantRevision);
    check(grant?.data.profile === intent.profile);
    if (operation?.receipt) check(execution);
  }
  return { grants, execution };
}
