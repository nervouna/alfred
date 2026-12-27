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

const incoming = "CASE WHEN json_valid(body) THEN json_extract(body, '$.clientId') END";
const indexes = [
  `CREATE INDEX journal_steering_body ON journal_events (${incoming}) WHERE ${incoming} IS NOT NULL`,
  "CREATE INDEX journal_steering_key ON journal_events (eventKey) WHERE eventKey GLOB 'steered:*'",
];
const schema = [...tables, ...indexes];

type Mode = "initialize" | "read" | "write";

function checkSchema(db: DatabaseSync, mode: Mode) {
  const objects = db.prepare(`
    SELECT sql FROM main.sqlite_schema
    WHERE sql IS NOT NULL AND (lower(name) GLOB 'journal_*' OR lower(tbl_name) GLOB 'journal_*')
    ORDER BY name
  `).all();
  if (mode === "initialize" && objects.length === 0) {
    for (const sql of schema) db.exec(sql);
    db.exec("INSERT INTO main.journal_meta VALUES (1)");
    return;
  }
  const legacy = objects.length === tables.length;
  if ((!legacy && objects.length !== schema.length) || objects.some((row, index) => row.sql !== schema[index])) {
    throw new Error("Incompatible journal schema");
  }
  const versions = db.prepare("SELECT version FROM main.journal_meta").all();
  if (versions.length !== 1 || versions[0]?.version !== 1) throw new Error("Unsupported journal schema version");
  if (legacy && mode !== "read") {
    for (const sql of indexes) db.exec(sql);
  }
}

export function messageOwner(db: DatabaseSync, principal: string) {
  const owners = db.prepare(`
    WITH steering AS (
      SELECT runId FROM main.journal_events WHERE eventKey GLOB 'steered:*' AND eventKey = ?
      UNION
      SELECT runId FROM main.journal_events WHERE ${incoming} IS NOT NULL AND ${incoming} = ?
    )
    SELECT runId FROM main.journal_commands WHERE principal = ? AND clientId = ?
    UNION ALL
    SELECT s.runId FROM steering s LEFT JOIN main.journal_commands c ON c.runId = s.runId
    WHERE c.principal = ? OR c.runId IS NULL
  `);
  return (clientId: string) => {
    const rows = owners.all("steered:" + clientId, clientId, principal, clientId, principal);
    if (rows.length > 1) throw new Error("Duplicate journal message");
    return rows[0]?.runId;
  };
}

export function transaction<T>(db: DatabaseSync, mode: Mode, work: () => T): T {
  db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    checkSchema(db, mode);
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
