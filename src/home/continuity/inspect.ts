import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { checkSchema, digest, ordered } from "../core-recovery/paired.ts";
import { check, readDatabase, single } from "../core-recovery/selection.ts";
import { frozenMember } from "../journal/inspect.ts";
import { readOrdinary } from "../print/files.ts";
import { Project, RecordSchema, Scope, type ContinuityRecord } from "./records.ts";

const name = "core.sqlite";
const schema = "7bda388dce2f74c36b76aceb4fefe0f49af4ddd37e19eecd88b23ae4975d9574";
const selection = z.strictObject({
  version: z.literal(1),
  files: z.strictObject({ [name]: frozenMember }),
  projects: z.unknown(),
});
const projectPin = z.strictObject({
  scope: Scope,
  entries: z.int().positive().max(128),
  recordsSha256: frozenMember.shape.sha256,
});

function select(manifest: unknown) {
  const { version, files, projects } = selection.parse(manifest);
  check(Array.isArray(projects) && projects.length > 0 && projects.length <= 32);
  return { version, files, projects: z.array(projectPin).parse(projects) };
}

function stamp(path: string, directory: boolean) {
  const stat = lstatSync(path, { bigint: true });
  check(Number(stat.uid) === process.getuid?.());
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  check((stat.mode & 0o7777n) === (directory ? 0o500n : 0o400n));
  return { dev: stat.dev, ino: stat.ino, changed: stat.ctimeNs };
}

function verify(directory: string, expected: z.infer<typeof frozenMember>) {
  check(isAbsolute(directory) && realpathSync.native(directory) === directory);
  const root = stamp(directory, true);
  const entries = opendirSync(directory);
  try {
    check(entries.readSync()?.name === name && entries.readSync() === null);
  } finally {
    entries.closeSync();
  }
  const path = join(directory, name);
  const file = stamp(path, false);
  const { data, sha256 } = readOrdinary(path, expected.length);
  check(data.length === expected.length && sha256 === expected.sha256);
  check(data[18] === 1 && data[19] === 1);
  const pageSize = data.readUInt16BE(16);
  check((pageSize === 1 ? 65536 : pageSize) * data.readUInt32BE(28) === data.length);
  check(isDeepStrictEqual(file, stamp(path, false)) && isDeepStrictEqual(root, stamp(directory, true)));
  return { root, file };
}

function readRecords(db: DatabaseSync, count: number) {
  const groups = new Map<string, [number, ContinuityRecord][]>();
  const rows = ordered(db, "continuity_events", count);
  for (const [index, row] of rows.entries()) {
    check(typeof row.scope === "string" && typeof row.record === "string");
    const record = RecordSchema.parse(JSON.parse(row.record));
    check(JSON.stringify(record) === row.record && JSON.stringify(record.scope) === row.scope);
    check(row.id === record.source.id);
    const group = groups.get(row.scope) ?? [];
    check(row.position === group.length + 1);
    group.push([index + 1, record]);
    groups.set(row.scope, group);
  }
  return [...groups.entries()];
}

function readProjects(db: DatabaseSync, pins: z.infer<typeof projectPin>[], count: number) {
  db.exec("BEGIN");
  checkSchema(db, schema);
  check(single(db, "SELECT version FROM continuity_schema").version === 1);
  check(db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok");
  const projects = ordered(db, "continuity_projects", pins.length);
  const groups = readRecords(db, count);
  check(groups.length === pins.length);
  let contextBytes = 0;
  const result = pins.map(({ scope, entries, recordsSha256 }, index) => {
    const project = projects[index]!;
    const [key, rows] = groups[index]!;
    check(project.scope === key && JSON.stringify(scope) === key);
    check(project.entries === entries && rows.length === entries);
    check(digest(JSON.stringify(rows)) === recordsSha256);
    const state = new Project();
    const history = rows.map(([, record], offset) => {
      state.append(record);
      const context = state.context();
      contextBytes += Buffer.byteLength(JSON.stringify(context));
      check(contextBytes <= 8 * 1024 * 1024);
      return { position: offset + 1, record, context: structuredClone(context) };
    });
    return { scope, history };
  });
  db.exec("COMMIT");
  return result;
}

export function inspectContinuity(directory: string, manifest: unknown) {
  try {
    const expected = select(manifest);
    const count = expected.projects.reduce((total, pin) => total + pin.entries, 0);
    check(count <= 256);
    const before = verify(directory, expected.files[name]);
    const projects = readDatabase(directory, name, db => readProjects(db, expected.projects, count));
    check(isDeepStrictEqual(expected, manifest));
    check(isDeepStrictEqual(before, verify(directory, expected.files[name])));
    return { projects };
  } catch {
    throw new Error("Invalid frozen continuity");
  }
}
