import { createHash } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { OPENAI_PRICING } from "../../agent/pricing.ts";
import { Charge } from "../core-recovery/calls.ts";
import { check, coreColumns, readDatabase } from "../core-recovery/selection.ts";
import { transaction } from "../journal/database.ts";
import { text } from "../journal/inspect.ts";
import { allowed, decodeEvent, decodeRun, RunId, type JournalEvent } from "../journal/records.ts";

interface Capture {
  directory: string;
  sha256: string;
}

const name = "core.sqlite";
const digest = /^[0-9a-f]{64}$/;

function stamp(path: string, directory: boolean) {
  const stat = fs.lstatSync(path, { bigint: true });
  check(Number(stat.uid) === process.getuid?.());
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  check((stat.mode & 0o7777n) === (directory ? 0o500n : 0o400n));
  return { dev: stat.dev, ino: stat.ino, changed: stat.ctimeNs, size: stat.size };
}

function pin({ directory, sha256 }: Capture) {
  check(isAbsolute(directory) && fs.realpathSync.native(directory) === directory && digest.test(sha256));
  const path = join(directory, name);
  const root = stamp(directory, true);
  const file = stamp(path, false);
  function verify() {
    check(fs.realpathSync.native(directory) === directory && isDeepStrictEqual(fs.readdirSync(directory), [name]));
    const bytes = fs.readFileSync(path, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK });
    check(bytes[18] === 1 && bytes[19] === 1 && BigInt(bytes.length) === file.size);
    const pageSize = bytes.readUInt16BE(16);
    check((pageSize === 1 ? 65536 : pageSize) * bytes.readUInt32BE(28) === bytes.length);
    check(createHash("sha256").update(bytes).digest("hex") === sha256);
    check(isDeepStrictEqual(file, stamp(path, false)) && isDeepStrictEqual(root, stamp(directory, true)));
  }
  verify();
  return { root, directory, verify };
}

const columns = {
  origin: "id snapshot writer",
  journal_meta: "version",
  journal_commands: "runId principal clientId conversationId intent",
  journal_events: "id runId eventKey at body",
  submissions: "runId device attempt",
  budget_meta: coreColumns.budget_meta,
  budget_attempts: coreColumns.budget_attempts,
  gateway_charges: "runId version identity charge",
};
const numbers = new Set(["id", "version", "actualMicros", "maxMicros", "runCapMicros"]);
type Row = Record<string, SQLOutputValue>;

function rows(db: DatabaseSync, table: keyof typeof columns) {
  const fields = db.prepare("SELECT name, hidden FROM pragma_table_xinfo(?) ORDER BY cid").all(table);
  check(fields.every(field => field.hidden === 0) && fields.map(field => field.name).join(" ") === columns[table]);
  const select = columns[table].split(" ").map(key => numbers.has(key) ? key : `CAST(${key} AS BLOB) AS ${key}`);
  const result: Row[] = [];
  for (const { ordinal, ...row } of db.prepare(`SELECT rowid AS ordinal, ${select.join(", ")} FROM ${table} ORDER BY rowid`).iterate()) {
    check(ordinal === result.length + 1);
    for (const [key, value] of Object.entries(row)) {
      if (value instanceof Uint8Array) row[key] = text(value);
    }
    result.push(row);
  }
  return result;
}

const billing = Charge.extend({
  runId: RunId, ownerId: z.literal("owner"), purpose: z.literal("chat"),
  model: z.string().refine(value => Object.hasOwn(OPENAI_PRICING.models, value)),
  maxMicros: z.int().positive(), status: Charge.shape.status.or(z.literal("released")),
});

function amount(charge: z.infer<typeof billing>) {
  const { status, maxMicros, runCapMicros, reason, actualMicros } = charge;
  check(charge.day.slice(0, 7) === charge.month && maxMicros <= runCapMicros);
  if (status === "settled") {
    check(reason === null && actualMicros !== null && actualMicros <= maxMicros);
    return { micros: actualMicros, unresolved: false };
  }
  if (status === "unresolved") {
    check(reason !== null);
    if (reason === "excess") check(actualMicros !== null && actualMicros > maxMicros);
    else if (reason !== "receipt interrupted") check(actualMicros === null);
  } else {
    check(reason === null && actualMicros === null);
  }
  if (status === "released") return { micros: 0, unresolved: false };
  return { micros: Math.max(maxMicros, actualMicros ?? 0), unresolved: true };
}

function readJournal(db: DatabaseSync) {
  const commands = rows(db, "journal_commands");
  const events = rows(db, "journal_events");
  const sequence = db.prepare("SELECT name, seq FROM sqlite_sequence").all();
  if (events.length === 0) check(!sequence.length);
  else check(sequence.length === 1 && sequence[0]?.name === "journal_events" && sequence[0].seq === events.length);
  const clients = new Set<string>();
  const claimed = new Set<string>();
  const runs = new Map<string, ReturnType<typeof decodeRun>>();
  const last = new Map<string, JournalEvent>();
  for (const row of events) {
    const id = RunId.parse(row.runId);
    const prior = runs.get(id);
    const command = prior?.receipt ?? commands[runs.size];
    check(command && command.runId === id);
    const record = { ...command, ...row, principal: "owner" };
    const event = decodeEvent(record);
    check(["accepted", "claimed", "done", "stopped", "failed"].includes(event.kind));
    check(prior ? allowed(prior, event) : event.kind === "accepted");
    if ("text" in event) check(event.text.isWellFormed() && !event.text.includes("\0"));
    const run = decodeRun(record, event, prior);
    if (!prior) {
      check(commands[runs.size]?.principal === "owner" && !clients.has(event.clientId));
      const { text, files } = run.intent;
      check(!files && text.isWellFormed() && !text.includes("\0"));
      check(!text.trimStart().startsWith("/") || text.trim() === "/stop");
      clients.add(event.clientId);
    }
    if (event.kind === "claimed") claimed.add(id);
    runs.set(id, run);
    last.set(id, event);
  }
  check(runs.size === commands.length);
  return { commands, events, runs, claimed, last };
}

function inspect(db: DatabaseSync, snapshot: string) {
  const tables = db.prepare(`
    SELECT name, type, strict FROM pragma_table_list
    WHERE schema = 'main' AND name NOT IN ('sqlite_schema', 'sqlite_sequence')
  `).all();
  for (const table of tables) check(table.type === "table" && table.strict === 1 && Object.hasOwn(columns, String(table.name)));
  const chargesPresent = tables.some(t => t.name === "gateway_charges");
  check(tables.length === Object.keys(columns).length - Number(!chargesPresent));
  const [origin, extra] = rows(db, "origin");
  check(origin?.id === 1 && origin.snapshot === snapshot && !extra);
  const writer = z.uuid().parse(origin.writer);
  const [meta, other] = rows(db, "budget_meta");
  check(meta?.id === 1 && meta.version === 1 && !other && z.uuid().safeParse(meta.session).success);
  const { commands, events, runs, claimed, last } = readJournal(db);
  const submissions = rows(db, "submissions");
  const attempts = rows(db, "budget_attempts");
  const deliveries = chargesPresent ? rows(db, "gateway_charges") : [];
  const submitted = new Map<string, string>();
  const ids = new Set<string>();
  for (const row of submissions) {
    const run = RunId.parse(row.runId);
    const attempt = z.uuid().parse(row.attempt);
    check(runs.has(run) && !submitted.has(run) && !ids.has(attempt));
    RunId.parse(row.device);
    submitted.set(run, attempt);
    ids.add(attempt);
  }
  const billed = new Map<string, z.infer<typeof billing>>();
  for (const row of attempts) {
    const charge = billing.parse(row);
    check(submitted.get(charge.runId) === charge.attemptId && !billed.has(charge.runId));
    billed.set(charge.runId, charge);
  }
  const receipts = new Map(deliveries.map(row => [row.runId, row]));
  check(receipts.size === deliveries.length);
  const totals = {
    commands: commands.length, events: events.length, answers: 0, pending: 0, charges: 0,
    settledMicros: 0, outstandingMicros: 0, unsettled: 0, unknown: 0, overages: 0, excessMicros: 0,
  };
  for (const [id, run] of runs) {
    const event = last.get(id)!;
    const stop = run.intent.text.trim() === "/stop";
    const charge = billed.get(id);
    if (claimed.has(id)) check(submitted.has(id));
    if (stop || !claimed.has(id)) check(!charge);
    const cost = charge ? amount(charge) : { micros: 0, unresolved: false };
    if (cost.unresolved) {
      totals.unsettled++;
      check(charge);
      if (charge.actualMicros === null) totals.unknown++;
      else if (charge.actualMicros > charge.maxMicros) {
        totals.overages++;
        totals.excessMicros += charge.actualMicros - charge.maxMicros;
      }
      totals.outstandingMicros += cost.micros;
    } else if (charge?.status === "settled") {
      totals.charges++;
      totals.settledMicros += cost.micros;
    }
    if (event.kind === "accepted" || event.kind === "claimed") {
      totals.pending++;
      continue;
    }
    if (event.kind === "done" && !stop) {
      check(charge?.status === "settled" && cost.micros > 0);
      totals.answers++;
    }
    check(charge?.status !== "held" && charge?.status !== "dispatched");
    const receipt = receipts.get(id);
    check(receipt?.version === 1 && receipts.delete(id));
    const identity = ["owner", event.conversationId, id, event.id, event.at, event.kind];
    check(receipt.identity === JSON.stringify(identity));
    check(receipt.charge === JSON.stringify({ model: charge?.model ?? null, ...cost }));
  }
  check(!receipts.size && Number.isSafeInteger(totals.settledMicros + totals.outstandingMicros));
  return { writer, session: meta.session, commands, events, submissions, attempts, deliveries, totals };
}

export function reconcile(snapshot: string, earlier: Capture, later: Capture) {
  try {
    check(digest.test(snapshot));
    const before = pin(earlier);
    const after = pin(later);
    check(!isDeepStrictEqual(before.root, after.root));
    const read = (dir: string) => readDatabase(dir, name, db => transaction(db, "read", () => inspect(db, snapshot)));
    const initial = read(before.directory);
    const current = read(after.directory);
    before.verify();
    after.verify();
    check(initial.writer === current.writer);
    for (const [index, row] of initial.attempts.entries()) {
      const active = row.status === "held" || row.status === "dispatched";
      if (active && initial.session !== current.session) {
        const recovered = { ...row, status: "unresolved", reason: row.status + " at restart" };
        check(isDeepStrictEqual(recovered, current.attempts[index]));
      } else {
        check(isDeepStrictEqual(row, current.attempts[index]));
      }
    }
    for (const key of ["commands", "events", "submissions", "deliveries"] as const) {
      const prior = initial[key];
      check(isDeepStrictEqual(prior, current[key].slice(0, prior.length)));
    }
    const delta = { ...current.totals };
    for (const key of Object.keys(delta) as (keyof typeof delta)[]) delta[key] -= initial.totals[key];
    return { before: initial.totals, after: current.totals, delta };
  } catch {
    throw new Error("Invalid stopped home comparison");
  }
}

if (import.meta.filename === process.argv[1]) {
  try {
    const [snapshot, before, first, after, last] = process.argv.slice(2);
    check(process.argv.length === 7 && snapshot && before && first && after && last);
    const result = reconcile(snapshot, { directory: before, sha256: first }, { directory: after, sha256: last });
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stderr.write("Invalid stopped home comparison\n");
    process.exitCode = 1;
  }
}
