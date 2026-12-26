import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { DEFAULT_BOT_ID } from "../../api/schema.ts";
import { evidence } from "./evidence.ts";
import { ArchiveError, names, verify, type ArchiveSnapshot } from "./source.ts";

export { ArchiveError, createSnapshot, type ArchiveSnapshot, type ArchiveSource } from "./source.ts";

const snapshots = `CREATE TABLE archive_snapshots_v1 (
  id TEXT PRIMARY KEY,
  manifest TEXT NOT NULL
) STRICT, WITHOUT ROWID`;

const sources = `CREATE TABLE archive_files_v1 (
  snapshot_id TEXT NOT NULL REFERENCES archive_snapshots_v1(id),
  name TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (snapshot_id, name)
) STRICT, WITHOUT ROWID`;

function schema(db: DatabaseSync, initialize: boolean) {
  const definitions = db.prepare("SELECT sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
  if (initialize && definitions.length === 0) {
    db.exec(snapshots);
    db.exec(sources);
    return;
  }
  if (!isDeepStrictEqual(definitions.map(row => row.sql), [sources, snapshots])) {
    throw new ArchiveError("Unsupported archive database");
  }
}

function load(db: DatabaseSync, snapshotId: string) {
  const row = db.prepare("SELECT manifest FROM main.archive_snapshots_v1 WHERE id = ?").get(snapshotId);
  if (!row) return;
  const rows = db.prepare("SELECT name, bytes FROM main.archive_files_v1 WHERE snapshot_id = ?").all(snapshotId);
  const files = Object.fromEntries(rows.map(row => [row.name, row.bytes]));
  const manifest = JSON.parse(String(row.manifest));
  const result = verify({ manifest, files });
  if (manifest.snapshotId !== snapshotId || JSON.stringify(result.snapshot.manifest) !== row.manifest) {
    throw new ArchiveError("Corrupt archive manifest");
  }
  return result;
}

function publish(db: DatabaseSync, snapshot: ArchiveSnapshot) {
  schema(db, true);
  const { manifest, files } = snapshot;
  const id = manifest.snapshotId;
  const previous = load(db, id);
  if (previous) {
    if (!isDeepStrictEqual(previous.snapshot, snapshot)) throw new ArchiveError("Archive snapshot conflict");
    return "unchanged";
  }
  db.prepare("INSERT INTO main.archive_snapshots_v1 (id, manifest) VALUES (?, ?)").run(id, JSON.stringify(manifest));
  const insert = db.prepare("INSERT INTO main.archive_files_v1 (snapshot_id, name, bytes) VALUES (?, ?, ?)");
  for (const name of names) insert.run(id, name, files[name]);
  if (!isDeepStrictEqual(load(db, id)?.snapshot, snapshot)) throw new ArchiveError("Incomplete archive write");
  return "imported";
}

export function restoreArchive(db: DatabaseSync, input: ArchiveSnapshot): "imported" | "unchanged" {
  const { snapshot } = verify(input);
  if (db.isTransaction) throw new ArchiveError("Archive requires a separate transaction");
  const needsTimeout = db.prepare("PRAGMA busy_timeout").get()?.timeout === 0;
  try {
    if (needsTimeout) db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    if (!db.isTransaction) throw new ArchiveError("Archive transaction did not start");
    const status = publish(db, snapshot);
    db.exec("COMMIT");
    if (db.isTransaction) throw new ArchiveError("Archive transaction did not commit");
    return status;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError("Archive publication failed");
  } finally {
    if (needsTimeout) db.exec("PRAGMA busy_timeout = 0");
  }
}

export function readArchive(db: DatabaseSync, snapshotId: string) {
  if (db.isTransaction) throw new ArchiveError("Cannot inspect an uncommitted archive");
  try {
    schema(db, false);
    const decoded = load(db, snapshotId);
    if (!decoded) throw new ArchiveError("Missing archive snapshot");
    const { events, ...records } = decoded;
    return {
      ...records,
      defaultBotId: DEFAULT_BOT_ID,
      ...evidence(events, records.tasks),
      history(afterId: number, limit: number) {
        if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(limit) || limit < 1) {
          throw new RangeError("Invalid archive page");
        }
        return events.slice(afterId, afterId + limit);
      },
    };
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError("Archive read failed");
  }
}
