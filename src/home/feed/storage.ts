import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { EventSchema, type Event } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { EventLog } from "../../events.ts";

export type Source = "home" | "store";
export type Binding = { owner: string; home: string; store: string };
type Positions = Record<Source, number>;
type Readers = {
  home: Pick<ApiEvents, "lastId" | "readSince">;
  store: Pick<EventLog, "lastId" | "readSince" | "contiguousSnapshot">;
};
type StoreView = { last: number; reader: ReturnType<EventLog["contiguousSnapshot"]> };
const pageSize = 64;
const allowed: Record<Source, ReadonlySet<Event["type"]>> = {
  home: new Set(["message.created", "run.updated", "question.asked", "question.answered"]),
  store: new Set([
    "task.updated", "document.updated", "document.removed", "annotation.updated",
    "idea.updated", "settings.updated", "bot.updated",
  ]),
};

const schema = [
  `CREATE TABLE feed_events (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    position INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    UNIQUE (source, position)
  ) STRICT`,
  "CREATE TABLE feed_state (id INTEGER PRIMARY KEY CHECK (id = 1), binding TEXT NOT NULL, length INTEGER NOT NULL) STRICT",
];

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid app feed evidence");
}

function hash(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function identity({ owner, home, store }: Binding) {
  for (const value of [owner, home, store]) {
    check(typeof value === "string" && value.trim().length > 0 && value.isWellFormed());
  }
  check(home !== store);
  return hash(owner, home, store);
}

function privateDirectory(path: string) {
  check(isAbsolute(path) && normalize(path) === path);
  const directory = dirname(path);
  check(realpathSync.native(directory) === directory);
  const parent = lstatSync(directory);
  check(parent.isDirectory() && (parent.mode & 0o077) === 0 && parent.uid === process.getuid?.());
}

function privateFile(path: string) {
  const file = lstatSync(path);
  check(file.isFile() && file.nlink === 1 && (file.mode & 0o077) === 0 && file.uid === process.getuid?.());
  return file;
}

function openPrivate(path: string, mode: "create" | "resume") {
  privateDirectory(path);
  if (mode === "create") closeSync(openSync(path, "wx", 0o600));
  const original = privateFile(path);
  check(mode === "create" || original.size > 0);
  function verify() {
    privateDirectory(path);
    const current = privateFile(path);
    check(current.dev === original.dev && current.ino === original.ino);
  }
  return { db: new DatabaseSync(path), verify };
}

function verifySchema(db: DatabaseSync) {
  check(db.prepare("PRAGMA user_version").get()?.user_version === 1);
  const objects = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
  check(isDeepStrictEqual(objects.map(row => row.sql), schema));
  check(db.prepare("PRAGMA quick_check").get()?.quick_check === "ok");
}

function targets(readers: Readers) {
  const home = readers.home.lastId();
  const store = readers.store.lastId();
  check(Number.isSafeInteger(home) && home >= 0 && Number.isSafeInteger(store) && store >= 0);
  check(Number.isSafeInteger(home + store));
  return { home, store };
}

function tail(before: Positions, after: Positions) {
  check(after.home >= before.home && after.store >= before.store);
  if (before.home < after.home && before.store < after.store) throw new Error("Ambiguous app feed order");
  if (before.home < after.home) return "home";
  if (before.store < after.store) return "store";
}

function fact(value: unknown, source: Source, position: number) {
  const parsed = EventSchema.safeParse(value);
  check(parsed.success && parsed.data.id === position && allowed[source].has(parsed.data.type));
  check(parsed.data.type !== "message.created" || parsed.data.data.channel === "app");
  return parsed.data;
}

export class FeedIndex {
  readonly #db: DatabaseSync;
  readonly #verifyFile: () => void;
  readonly #readers: Readers;
  readonly #positions: Positions = { home: 0, store: 0 };
  #run?: string;

  constructor(path: string, mode: "create" | "resume", binding: Binding, readers: Readers) {
    this.#readers = readers;
    const target = targets(readers);
    const key = identity(binding);
    if (mode === "create") tail(this.#positions, target);
    else check(mode === "resume");
    const { db, verify } = openPrivate(path, mode);
    this.#db = db;
    this.#verifyFile = verify;
    try {
      verify();
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
      if (mode === "create") {
        for (const sql of schema) db.exec(sql);
        db.exec("PRAGMA user_version=1");
        db.prepare("INSERT INTO feed_state VALUES (1, ?, 0)").run(key);
      }
      verifySchema(db);
      const state = db.prepare("SELECT binding, length FROM feed_state WHERE id=1").get();
      check(state?.binding === key);
      this.#verifyPositions(state.length, target);
      this.#verifyPrefix(target);
      const source = tail(this.#positions, target);
      if (source) this.#append(source, target);
      db.exec("COMMIT");
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get length() {
    return this.#positions.home + this.#positions.store;
  }

  get run() {
    return this.#run;
  }

  #record(event: Event) {
    if (event.type === "run.updated") {
      this.#run = event.data.status === "running" ? event.data.id : undefined;
    }
  }

  #verifyPositions(length: unknown, target: Positions) {
    const rows = this.#db.prepare("SELECT id, source, position FROM feed_events ORDER BY id");
    for (const row of rows.iterate()) {
      check(row.id === this.length + 1);
      const source = row.source;
      check(source === "home" || source === "store");
      this.#positions[source]++;
      check(row.position === this.#positions[source] && row.position <= target[source]);
    }
    check(length === this.length);
  }

  #verifyPrefix(target: Positions) {
    for (const page of this.pages(0, this.length, target)) {
      for (const event of page) this.#record(event);
    }
  }

  #storeView(last: number, count: number): StoreView {
    const { store } = this.#readers;
    if (!last || count <= pageSize) return { last, reader: store };
    const reader = store.contiguousSnapshot();
    check(reader.lastId() === last);
    return { last, reader };
  }

  #batch(source: Source, after: number, count: number, home: number, store: StoreView) {
    const last = source === "home" ? home : store.last;
    const reader = source === "home" ? this.#readers.home : store.reader;
    const page = reader.readSince(after, count + 1);
    check(page.length === Math.min(last - after, count + 1));
    if (page.length > count) check(page[count]!.id === after + count + 1);
    return page.slice(0, count).map((value, i) => fact(value, source, after + i + 1));
  }

  #append(source: Source, target: Positions) {
    const last = target[source];
    const store = this.#storeView(target.store, target.store - this.#positions.store);
    const insert = this.#db.prepare("INSERT INTO feed_events VALUES (?, ?, ?, ?)");
    while (this.#positions[source] < last) {
      const after = this.#positions[source];
      const events = this.#batch(source, after, Math.min(pageSize, last - after), target.home, store);
      for (const event of events) {
        const id = this.length + 1;
        insert.run(id, source, event.id, hash(id, source, event));
        this.#record(event);
        this.#positions[source] = event.id;
      }
    }
    check(this.#db.prepare("UPDATE feed_state SET length=? WHERE id=1").run(this.length).changes === 1);
  }

  capture() {
    this.#verifyFile();
    const target = targets(this.#readers);
    const source = tail(this.#positions, target);
    if (!source) return;
    this.#verifyPrefix(target);
    this.#db.exec("BEGIN EXCLUSIVE");
    this.#append(source, target);
    this.#db.exec("COMMIT");
  }

  verifyNotice(source: Source, input: Event) {
    const event = fact(input, source, input.id);
    const row = this.#db.prepare("SELECT id, fingerprint FROM feed_events WHERE source=? AND position=?").get(source, event.id);
    check(row && row.fingerprint === hash(row.id, source, event));
  }

  #page(after: number, count: number, home: number, store: StoreView) {
    const rows = this.#db.prepare("SELECT * FROM feed_events WHERE id > ? ORDER BY id LIMIT ?").all(after, count);
    check(rows.length === Math.min(count, this.length - after));
    const result: Event[] = [];
    for (const source of ["home", "store"] as const) {
      const selected = rows.filter(row => row.source === source);
      if (!selected.length) continue;
      const start = Number(selected[0]!.position) - 1;
      const events = this.#batch(source, start, selected.length, home, store);
      for (const [index, row] of selected.entries()) {
        const event = events[index]!;
        const id = Number(row.id);
        check(row.position === event.id && row.fingerprint === hash(id, source, event));
        result[id - after - 1] = { ...event, id };
      }
    }
    return result;
  }

  *pages(after: number, limit: number, target = this.#positions) {
    const end = Math.min(this.length, after + limit);
    const store = this.#storeView(target.store, end - after);
    while (after < end) {
      const count = Math.min(pageSize, end - after);
      yield this.#page(after, count, target.home, store);
      after += count;
    }
  }

  close() {
    this.#db.close();
  }
}
