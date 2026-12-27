import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { DEFAULT_BOT_ID as bot } from "../../api/schema.ts";
import { Project, RecordSchema } from "../continuity/records.ts";
import { transaction } from "../journal/database.ts";
import { allowed, decodeEvent, decodeRun, RunId, type JournalEvent } from "../journal/records.ts";
import { check, single } from "./selection.ts";

export function readCommand(db: DatabaseSync) {
  return transaction(db, "read", () => {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
    check(tables.map(row => row.name).join(" ") === "journal_commands journal_events journal_meta sqlite_sequence");
    const command = single(db, "SELECT * FROM journal_commands");
    check(command.principal === "owner" && command.conversationId === bot);
    const rows = db.prepare("SELECT * FROM journal_events ORDER BY id LIMIT 33").all();
    check(rows.length <= 32 && single(db, "SELECT seq FROM sqlite_sequence").seq === rows.length);
    const events: JournalEvent[] = [];
    let run: ReturnType<typeof decodeRun> | undefined;
    for (const row of rows) {
      check(row.runId === command.runId && row.id === events.length + 1);
      const record = { ...command, ...row };
      const event = decodeEvent(record);
      check(event.kind !== "steered");
      check(run ? allowed(run, event) : event.kind === "accepted");
      events.push(event);
      run = decodeRun(record, event);
    }
    check(run && run.intent.input === "text" && !run.intent.files);
    const assignment = {
      principal: command.principal, bot, conversation: bot, role: "primary" as const, turn: run.receipt.runId,
    };
    return { assignment, intent: run.intent, state: run.state, waiting: run.pending, events };
  });
}

export type Command = ReturnType<typeof readCommand>;

export function readProject(db: DatabaseSync, command: Command) {
  const { assignment, intent, events } = command;
  const scope = { principalId: assignment.principal, conversationId: bot, projectId: "scratch", botId: bot };
  const index = single(db, "SELECT * FROM continuity_projects");
  check(index.scope === JSON.stringify(scope));
  const rows = db.prepare("SELECT * FROM continuity_events ORDER BY position LIMIT 129").all();
  check(rows.length === index.entries && rows.length <= 128);
  const project = new Project();
  for (const row of rows) {
    check(row.scope === index.scope && row.position === project.records.size + 1);
    const record = RecordSchema.parse(JSON.parse(String(row.record)));
    check(row.record === JSON.stringify(record) && row.id === record.source.id && JSON.stringify(record.scope) === row.scope);
    if (record.entry.kind === "request") check(row.id === "request." + assignment.turn);
    if (record.entry.kind === "verified") check(row.id === "verified." + assignment.turn);
    project.append(record);
  }
  const { request, agreements, lastVerified, pending, proposals } = project.context();
  const claim = events.find(event => event.kind === "claimed");
  check(request && request.source.at === claim?.at && request.text === intent.text);
  const active = agreements.map(agreement => ({
    ...agreement,
    owner: project.records.get(agreement.owner.id)!,
    assistant: project.records.get(agreement.assistant.id)!,
  }));
  return { request, agreements: active, lastVerified, pending, proposals };
}

const devices = z.strictObject({
  submit: RunId,
  answer: RunId.optional(),
});

export function readDevices(db: DatabaseSync, runId: string) {
  const rows = db.prepare("SELECT * FROM turn_devices LIMIT 3").all();
  check(rows.length <= 2 && rows.every(row => row.run === runId));
  const result = devices.parse(Object.fromEntries(rows.map(row => [row.action, row.device])));
  check(Object.keys(result).length === rows.length);
  return result;
}
