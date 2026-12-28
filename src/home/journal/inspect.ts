import { createHash } from "node:crypto";
import { constants, lstatSync, opendirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { check, readDatabase, single } from "../core-recovery/selection.ts";
import { transaction } from "./database.ts";
import { allowed, decodeEvent, decodeRun, Identifier, type JournalEvent } from "./records.ts";

const name = "commands.sqlite";
export const frozenMember = z.strictObject({
  length: z.int().positive().max(4 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const selection = z.strictObject({
  version: z.literal(1),
  principal: Identifier.max(256),
  files: z.strictObject({ [name]: frozenMember }),
});

function stamp(path: string, directory = false) {
  const stat = lstatSync(path, { bigint: true });
  check(Number(stat.uid) === process.getuid?.());
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  check((stat.mode & 0o7777n) === (directory ? 0o500n : 0o400n));
  return { dev: stat.dev, ino: stat.ino, changed: stat.ctimeNs, size: Number(stat.size) };
}

type Member = z.infer<typeof frozenMember>;

function verifyFile(path: string, expected: Member) {
  const file = stamp(path);
  check(file.size === expected.length);
  const bytes = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
  check(bytes.length === file.size && createHash("sha256").update(bytes).digest("hex") === expected.sha256);
  check(bytes[18] === 1 && bytes[19] === 1);
  const pageSize = bytes.readUInt16BE(16);
  check((pageSize === 1 ? 65536 : pageSize) * bytes.readUInt32BE(28) === file.size);
  check(isDeepStrictEqual(file, stamp(path)));
  return file;
}

export function verifyJournalFiles(directory: string, expected: { [name]: Member; "core.sqlite"?: Member }) {
  check(isAbsolute(directory) && realpathSync.native(directory) === directory);
  const root = stamp(directory, true);
  const core = expected["core.sqlite"];
  const names = new Set(core ? [name, "core.sqlite"] : [name]);
  const entries = opendirSync(directory);
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) check(names.delete(entry.name));
    check(names.size === 0);
  } finally {
    entries.closeSync();
  }
  const commands = verifyFile(join(directory, name), expected[name]);
  const database = core && verifyFile(join(directory, "core.sqlite"), core);
  check(isDeepStrictEqual(root, stamp(directory, true)));
  return { root, commands, database };
}

const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

export function text(value: unknown) {
  check(value instanceof Uint8Array && value.length <= 128 * 1024);
  return decoder.decode(value);
}

function readCommands(db: DatabaseSync, principal: string) {
  const rows = db.prepare(`
    SELECT CAST(runId AS BLOB) AS runId, CAST(principal AS BLOB) AS principal,
           CAST(clientId AS BLOB) AS clientId, CAST(conversationId AS BLOB) AS conversationId,
           CAST(intent AS BLOB) AS intent FROM journal_commands
  `);
  const commands = new Map<string, Record<string, string>>();
  for (const row of rows.iterate()) {
    const runId = text(row.runId);
    check(text(row.principal) === principal && !commands.has(runId) && commands.size < 1024);
    commands.set(runId, {
      runId, principal, clientId: text(row.clientId), conversationId: text(row.conversationId), intent: text(row.intent),
    });
  }
  check(commands.size > 0);
  return commands;
}

function readHistory(db: DatabaseSync, principal: string) {
  check(db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok");
  const sequence = single(db, "SELECT CAST(name AS BLOB) AS name, seq FROM sqlite_sequence");
  check(text(sequence.name) === "journal_events");
  const inputs = readCommands(db, principal);
  const rows = db.prepare(`
    SELECT id, CAST(runId AS BLOB) AS runId, CAST(eventKey AS BLOB) AS eventKey,
           CAST(at AS BLOB) AS at, CAST(body AS BLOB) AS body FROM journal_events ORDER BY id
  `);
  const runs = new Map<string, ReturnType<typeof decodeRun>>();
  const clients = new Set<string>();
  const events: JournalEvent[] = [];
  for (const row of rows.iterate()) {
    check(row.id === events.length + 1 && events.length < 4096);
    const runId = text(row.runId);
    const command = inputs.get(runId);
    check(command);
    const record = { ...command, id: row.id, at: text(row.at), eventKey: text(row.eventKey), body: text(row.body) };
    const event = decodeEvent(record);
    const prior = runs.get(runId);
    check(prior ? allowed(prior, event) : event.kind === "accepted");
    if ("text" in event) check(event.text.isWellFormed());
    const run = decodeRun(record, event, prior);
    if (event.kind === "accepted") {
      check(run.intent.text.isWellFormed());
      for (const file of run.intent.files ?? []) check(file.path.isWellFormed());
    }
    if (event.kind === "accepted" || event.kind === "steered") {
      check(!clients.has(event.clientId));
      clients.add(event.clientId);
    }
    runs.set(runId, run);
    events.push(event);
  }
  check(events.length === sequence.seq && runs.size === inputs.size);
  const commands = Array.from(runs.values(), run => ({
    ...run, open: run.state === "accepted" || run.state === "running" || run.state === "waiting",
  }));
  return { principal, commands, events };
}

export function readJournalHistory(db: DatabaseSync, principal: string) {
  const history = readHistory(db, principal);
  for (const event of history.events) {
    check(event.kind !== "replied" && !(event.kind === "steered" && event.queue));
  }
  return history;
}

export function readBusyTextHistory(db: DatabaseSync, principal: string) {
  const history = readHistory(db, principal);
  const [first, next] = history.commands;
  check(first?.steering?.queue && history.commands.length <= 2 && !next?.steering);
  return history;
}

export function inspectJournal(directory: string, manifest: unknown) {
  try {
    const { files, principal } = selection.parse(manifest);
    const before = verifyJournalFiles(directory, files);
    const result = readDatabase(directory, name, db => transaction(db, "read", () => {
      const extra = db.prepare(`
        SELECT 1 FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'journal_*' AND name != 'sqlite_sequence'
      `).get();
      check(!extra);
      return readJournalHistory(db, principal);
    }));
    check(isDeepStrictEqual(before, verifyJournalFiles(directory, files)));
    return result;
  } catch {
    throw new Error("Invalid frozen journal");
  }
}
