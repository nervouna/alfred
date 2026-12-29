import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { EventSchema, MessageSendSchema, QuestionAnswerSchema, type Event } from "../../api/schema.ts";
import { InvalidAnswer } from "../../channels.ts";
import type { EventListener } from "../../events.ts";
import { normalize, type MessageSend } from "../journal/records.ts";
import { Id } from "../operations/records.ts";
import { type Open, type QuestionView, Target, reply } from "./records.ts";

const unavailable = "Question storage unavailable";

function decode(row: Record<string, SQLOutputValue>) {
  const event = EventSchema.parse(JSON.parse(String(row.event)));
  if (row.id !== event.id || row.event !== JSON.stringify(event)) throw new Error();
  return event;
}

function opened(row: Record<string, SQLOutputValue>) {
  const event = decode(row);
  const target = Target.parse(JSON.parse(String(row.target)));
  if (event.type !== "question.asked" || row.request !== target.id || row.asked !== event.data.id ||
      event.data.runId !== target.assignment.turn || event.data.botId !== undefined) throw new Error();
  return { target, question: event.data };
}

export class QuestionStore {
  readonly #db: DatabaseSync;
  readonly #device: string;
  readonly #listeners = new Set<EventListener>();
  #sent = 0;
  #publishing = false;

  constructor(db: DatabaseSync, device: string) {
    this.#db = db;
    this.#device = device;
    this.#atomic(() => {
      Id.parse(device);
      const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'home_questions_*'").get();
      if (!exists) {
        db.exec(`
          CREATE TABLE home_questions_meta (version INTEGER PRIMARY KEY CHECK(version = 1), device TEXT NOT NULL) STRICT;
          CREATE TABLE home_questions_rejected (client TEXT PRIMARY KEY) STRICT;
          CREATE TABLE home_questions_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, request TEXT UNIQUE, target TEXT,
            asked TEXT UNIQUE, settled TEXT UNIQUE REFERENCES home_questions_events(asked), client TEXT UNIQUE, command TEXT
          ) STRICT;
        `);
        db.prepare("INSERT INTO home_questions_meta VALUES (1, ?)").run(device);
      }
      this.#sent = this.lastId();
    });
  }

  #atomic<T>(action: () => T) {
    const db = this.#db;
    if (!db.isOpen || db.isTransaction) throw new Error(unavailable);
    try {
      db.exec("BEGIN IMMEDIATE");
      const value = action();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
      if (error instanceof InvalidAnswer) throw error;
      throw new Error(unavailable);
    }
  }

  change<T>(action: () => T, committed?: (result: T) => void) {
    const result = this.#atomic(() => {
      this.lastId();
      return action();
    });
    committed?.(result);
    this.#publish();
    return result;
  }

  lastId() {
    try {
      const row = this.#db.prepare(`
        SELECT device, (SELECT count(*) FROM home_questions_events) AS size,
          (SELECT seq FROM sqlite_sequence WHERE name = 'home_questions_events') AS last
        FROM home_questions_meta WHERE version = 1
      `).get();
      if (row?.device !== this.#device || typeof row.size !== "number" || (row.last ?? 0) !== row.size) throw new Error();
      return row.size;
    } catch {
      throw new Error(unavailable);
    }
  }

  readSince(after: number, limit = 1000) {
    try {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 0) throw new Error();
      this.lastId();
      const rows = this.#db.prepare("SELECT id, event FROM home_questions_events WHERE id > ? ORDER BY id LIMIT ?").all(after, limit);
      return rows.map(decode);
    } catch {
      throw new Error(unavailable);
    }
  }

  subscribe(listener: EventListener) {
    if (!this.#listeners.size) this.#sent = this.lastId();
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #publish() {
    if (this.#publishing || !this.#listeners.size) return;
    this.#publishing = true;
    try {
      while (this.#sent < this.lastId()) {
        for (const event of this.readSince(this.#sent)) {
          this.#sent = event.id;
          for (const listener of [...this.#listeners]) {
            try { listener(structuredClone(event)); } catch { this.#listeners.delete(listener); }
          }
        }
      }
    } finally {
      this.#publishing = false;
    }
  }

  get(id: string) {
    const row = this.#db.prepare("SELECT * FROM home_questions_events WHERE request = ?").get(id);
    if (row) return opened(row);
  }

  pending() {
    const row = this.#db.prepare(`
      SELECT * FROM home_questions_events WHERE asked IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM home_questions_events AS answer WHERE answer.settled = home_questions_events.asked
      ) ORDER BY id DESC LIMIT 1
    `).get();
    if (row) return opened(row);
  }

  view({ question }: Open): QuestionView {
    const stored = this.#db.prepare("SELECT * FROM home_questions_events WHERE settled = ?").get(question.id);
    if (!stored) return { status: "pending", question };
    const event = decode(stored);
    if (event.type !== "question.answered" || event.data.id !== question.id || event.data.runId !== question.runId) throw new Error();
    if (event.data.cancelled) return { status: "cancelled", question };
    const command = QuestionAnswerSchema.or(MessageSendSchema).parse(JSON.parse(String(stored.command)));
    const result = reply(question, command);
    if (!result || !isDeepStrictEqual(result.answers, event.data.answers)) throw new Error();
    return result;
  }

  received(clientId: string) {
    try {
      const row = this.#db.prepare("SELECT command FROM home_questions_events WHERE client = ?").get(clientId);
      if (row) return normalize(JSON.parse(String(row.command)));
    } catch {
      throw new Error(unavailable);
    }
  }

  rejected(clientId: string) {
    return !!this.#db.prepare("SELECT 1 FROM home_questions_rejected WHERE client = ?").get(clientId);
  }

  reject(clientId: string) {
    this.#db.prepare("INSERT INTO home_questions_rejected VALUES (?)").run(clientId);
    return "conflict" as const;
  }

  get isOpen() {
    return this.#db.isOpen;
  }

  get busy() {
    return this.#db.isOpen && this.#db.isTransaction;
  }

  append(event: Pick<Event, "type" | "data">, info: { target?: Target; command?: unknown } = {}) {
    const { type, data } = event;
    const at = "at" in data ? data.at : new Date().toISOString();
    const value = EventSchema.parse({ id: this.lastId() + 1, at, type, data });
    if (!isDeepStrictEqual(value.data, data)) throw new Error();
    const target = info.target;
    const asked = value.type === "question.asked" ? value.data.id : null;
    const settled = value.type === "question.answered" ? value.data.id : null;
    const client = value.type === "message.created" ? value.data.clientId : null;
    this.#db.prepare(
      "INSERT INTO home_questions_events (event, request, target, asked, settled, client, command) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(JSON.stringify(value), target?.id ?? null, JSON.stringify(target) ?? null, asked, settled, client ?? null, JSON.stringify(info.command) ?? null);
  }

  inbound(command: MessageSend, runId?: string) {
    const { text, files = [], clientId, input } = command;
    this.append({ type: "message.created", data: {
      id: randomUUID(), at: new Date().toISOString(), channel: "app", direction: "in", text, files, clientId,
      ...(input === "voice" && { input }), ...(runId && { runId }),
    } }, { command });
  }

  outbound(text: string) {
    this.append({ type: "message.created", data: {
      id: randomUUID(), at: new Date().toISOString(), channel: "app", direction: "out", text, files: [],
    } });
  }
}
