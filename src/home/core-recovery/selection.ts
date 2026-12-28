import { createHash } from "node:crypto";
import { constants, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const member = z.strictObject({
  length: z.int().positive().max(1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const files = z.strictObject({ "commands.sqlite": member, "core.sqlite": member, "grants.jsonl": member });
const selection = z.strictObject({ version: z.literal(1), files });
const names = files.keyof().options;

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error();
}

function stamp(path: string, directory = false) {
  const stat = lstatSync(path, { bigint: true });
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  check((stat.mode & 0o222n) === 0n);
  return { dev: stat.dev, ino: stat.ino, size: Number(stat.size), changed: stat.ctimeNs };
}

function verify(directory: string, expected: z.infer<typeof files>) {
  const identity = [stamp(directory, true)];
  const entries = readdirSync(directory);
  check(entries.length === names.length && names.every(name => entries.includes(name)));
  let grants = "";
  for (const name of names) {
    const path = join(directory, name);
    const info = stamp(path);
    check(info.size === expected[name].length);
    const bytes = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
    check(bytes.length === info.size && createHash("sha256").update(bytes).digest("hex") === expected[name].sha256);
    check(isDeepStrictEqual(info, stamp(path)));
    identity.push(info);
    if (name === "grants.jsonl") grants = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
    else check(bytes[18] === 1 && bytes[19] === 1);
  }
  return { grants, identity };
}

export function frozenSelection(directory: string, manifest: unknown) {
  const expected = selection.parse(manifest);
  check(isAbsolute(directory));
  const before = verify(directory, expected.files);
  return {
    grants: before.grants,
    verify() {
      check(isDeepStrictEqual(before, verify(directory, expected.files)));
    },
  };
}

export function readDatabase<T>(directory: string, name: "core.sqlite" | "commands.sqlite", read: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(join(directory, name), { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    check(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view')").get());
    check(db.prepare("PRAGMA user_version").get()?.user_version === 0);
    check(db.prepare("PRAGMA quick_check").get()?.quick_check === "ok");
    check(!db.prepare("PRAGMA foreign_key_check").get());
    return read(db);
  } finally {
    db.close();
  }
}

export function single(db: DatabaseSync, sql: string) {
  const rows = db.prepare(sql + " LIMIT 2").all();
  check(rows.length === 1);
  return rows[0]!;
}

export const coreColumns = {
  continuity_schema: "version",
  continuity_projects: "scope entries",
  continuity_events: "scope position id record",
  model_version: "version",
  model_proposals: "sequence id scope card decision trial",
  model_turns: "scope turn proposal state",
  budget_meta: "id version session",
  budget_attempts: "attemptId ownerId runId model purpose maxMicros runCapMicros day month status reason actualMicros",
  turn_calls: "id run request phase response",
  turn_devices: "run action device",
  operation_schema: "version",
  operation_writes: "operation_id intent_id intent card phase decision receipt",
};

export function checkCore(db: DatabaseSync) {
  const tables = db.prepare("SELECT * FROM pragma_table_list WHERE schema = 'main' AND name != 'sqlite_schema'").all();
  check(tables.length === Object.keys(coreColumns).length);
  for (const [table, fields] of Object.entries(coreColumns)) {
    const info = tables.find(item => item.name === table);
    check(info?.type === "table" && info.strict === 1);
    const actual = db.prepare("SELECT name FROM pragma_table_xinfo(?) ORDER BY cid").all(table);
    check(actual.map(row => row.name).join(" ") === fields);
  }
  checkVersions(db);
}

export function checkVersions(db: DatabaseSync) {
  for (const table of ["model_version", "budget_meta", "operation_schema", "continuity_schema"]) {
    check(single(db, "SELECT version FROM " + table).version === 1);
  }
}
