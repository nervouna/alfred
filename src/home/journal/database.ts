import type { DatabaseSync } from "node:sqlite";

const tables = [
  `CREATE TABLE journal_commands (
    runId TEXT PRIMARY KEY,
    principal TEXT NOT NULL,
    clientId TEXT NOT NULL,
    conversationId TEXT NOT NULL,
    intent TEXT NOT NULL,
    UNIQUE (principal, clientId)
  ) STRICT`,
  `CREATE TABLE journal_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    runId TEXT NOT NULL REFERENCES journal_commands(runId),
    eventKey TEXT NOT NULL,
    at TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (runId, eventKey)
  ) STRICT`,
  "CREATE INDEX journal_history ON journal_events (runId, id)",
  "CREATE TABLE journal_meta (version INTEGER PRIMARY KEY) STRICT",
];

function checkSchema(db: DatabaseSync, initialize: boolean) {
  const objects = db.prepare(`
    SELECT sql FROM main.sqlite_schema
    WHERE sql IS NOT NULL AND (lower(name) GLOB 'journal_*' OR lower(tbl_name) GLOB 'journal_*')
    ORDER BY name
  `).all();
  if (initialize && objects.length === 0) {
    for (const sql of tables) db.exec(sql);
    db.exec("INSERT INTO main.journal_meta VALUES (1)");
    return;
  }
  if (objects.length !== tables.length || objects.some((row, index) => row.sql !== tables[index])) {
    throw new Error("Incompatible journal schema");
  }
  const versions = db.prepare("SELECT version FROM main.journal_meta").all();
  if (versions.length !== 1 || versions[0]?.version !== 1) throw new Error("Unsupported journal schema version");
}

export function transaction<T>(db: DatabaseSync, mode: "initialize" | "read" | "write", work: () => T): T {
  db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    checkSchema(db, mode === "initialize");
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
