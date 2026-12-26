import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import {
  check, Id, Project, RecordSchema, Scope,
  type ContinuityContext, type ContinuityEntry, type ContinuityRecord, type ContinuityScope, type ContinuitySource,
} from "./records.ts";

export type { ContinuityContext, ContinuityEntry, ContinuityRecord, ContinuityScope, ContinuitySource } from "./records.ts";

export class ContinuityStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.transaction("BEGIN IMMEDIATE", () => {
      const existing = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'continuity_*'").get();
      if (!existing) {
        db.exec(`
          CREATE TABLE continuity_schema (version INTEGER PRIMARY KEY) STRICT;
          INSERT INTO continuity_schema VALUES (1);
          CREATE TABLE continuity_projects (scope TEXT PRIMARY KEY, entries INTEGER NOT NULL) STRICT;
          CREATE TABLE continuity_events (
            scope TEXT NOT NULL,
            position INTEGER NOT NULL,
            id TEXT NOT NULL UNIQUE,
            record TEXT NOT NULL,
            PRIMARY KEY (scope, position)
          ) STRICT;
        `);
      }
      this.checkSchema();
    });
  }

  record(scope: ContinuityScope, source: ContinuitySource, entry: ContinuityEntry): void {
    this.transaction("BEGIN IMMEDIATE", () => {
      const record = RecordSchema.parse({ scope, source, entry });
      const key = JSON.stringify(record.scope);
      const project = this.read(key);
      const existing = project.records.get(record.source.id);
      if (existing) {
        check(isDeepStrictEqual(existing, record));
        return;
      }
      project.append(record);
      this.db.prepare("INSERT INTO continuity_events (scope, position, id, record) VALUES (?, ?, ?, ?)")
        .run(key, project.records.size, record.source.id, JSON.stringify(record));
      this.db.prepare(`
        INSERT INTO continuity_projects (scope, entries) VALUES (?, 1)
        ON CONFLICT (scope) DO UPDATE SET entries = entries + 1
      `).run(key);
    });
  }

  context(scope: ContinuityScope): ContinuityContext {
    return this.transaction("BEGIN", () => this.read(JSON.stringify(Scope.parse(scope))).context());
  }

  inspect(scope: ContinuityScope, id: string): ContinuityRecord | undefined {
    return this.transaction("BEGIN", () => this.read(JSON.stringify(Scope.parse(scope))).records.get(Id.parse(id)));
  }

  private checkSchema(): void {
    const rows = this.db.prepare("SELECT version FROM continuity_schema").all();
    check(rows.length === 1 && rows[0]?.version === 1);
  }

  private read(key: string): Project {
    this.checkSchema();
    const project = new Project();
    const expected = this.db.prepare("SELECT entries FROM continuity_projects WHERE scope = ?").get(key);
    const rows = this.db.prepare("SELECT id, position, record FROM continuity_events WHERE scope = ? ORDER BY position").all(key);
    check(rows.length === (expected?.entries ?? 0));
    for (const row of rows) {
      check(typeof row.record === "string" && row.position === project.records.size + 1);
      const record = RecordSchema.parse(JSON.parse(row.record));
      check(row.id === record.source.id && JSON.stringify(record.scope) === key && JSON.stringify(record) === row.record);
      project.append(record);
    }
    return project;
  }

  private transaction<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", operation: () => T): T {
    let started = false;
    try {
      this.db.exec(begin);
      started = true;
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch {
      if (started && this.db.isTransaction) this.db.exec("ROLLBACK");
      throw new Error("Invalid continuity record");
    }
  }
}
