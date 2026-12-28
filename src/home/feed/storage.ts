import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { EventSchema, type Event } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { EventLog } from "../../events.ts";
import type { Initiative } from "../initiative/index.ts";

const sources = ["home", "store", "initiative"] as const;
export type Source = typeof sources[number];
export type Binding = { owner: string; home: string; store: string; bot?: string; initiative?: string };
type InitiativeReader = ReturnType<typeof Initiative.deliveries>;
type InitiativeView = ReturnType<InitiativeReader["snapshot"]>;
type Positions = Record<Source, number>;
type Readers = {
  home: Pick<ApiEvents, "lastId" | "readSince">;
  store: Pick<EventLog, "lastId" | "readSince" | "contiguousSnapshot">;
  initiative?: InitiativeReader;
};
type StoreView = { last: number; reader: ReturnType<EventLog["contiguousSnapshot"]> };
const pageSize = 64;
const allowed: Record<Source, ReadonlySet<Event["type"]>> = {
  home: new Set(["message.created", "run.updated", "question.asked", "question.answered"]),
  initiative: new Set(["run.updated", "message.created"]),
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

function identity({ owner, home, store, bot, initiative }: Binding, reader?: InitiativeReader) {
  for (const value of [owner, home, store]) {
    check(typeof value === "string" && value.trim().length > 0 && value.isWellFormed());
  }
  check(home !== store);
  if (!reader) {
    check(bot === undefined && initiative === undefined);
    return hash(owner, home, store);
  }
  check(typeof initiative === "string" && initiative.trim().length > 0 && initiative.isWellFormed());
  check(initiative !== home && initiative !== store);
  return hash(owner, home, store, bot, initiative, reader.generation);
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

function targets(readers: Readers, view?: InitiativeView) {
  const home = readers.home.lastId();
  const store = readers.store.lastId();
  const initiative = view?.length ?? 0;
  check(Number.isSafeInteger(home) && home >= 0 && Number.isSafeInteger(store) && store >= 0);
  check(Number.isSafeInteger(home + store + initiative));
  return { home, store, initiative };
}

function tail(before: Positions, after: Positions) {
  for (const source of sources) check(after[source] >= before[source]);
  const changed = sources.filter(source => after[source] > before[source]);
  if (changed.length > 1) throw new Error("Ambiguous app feed order");
  return changed[0];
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
  readonly #positions: Positions = { home: 0, store: 0, initiative: 0 };
  readonly #runs = new Map<string, Source>();
  readonly #messages = new Set<string>();
  #view?: InitiativeView;
  #run?: string;

  constructor(path: string, mode: "create" | "resume", binding: Binding, readers: Readers, askGeneration?: string) {
    this.#readers = readers;
    const original = identity(binding, readers.initiative);
    const key = askGeneration ? hash(original, "ask", askGeneration) : original;
    this.#view = readers.initiative?.snapshot();
    const target = targets(readers, this.#view);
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
    return this.#positions.home + this.#positions.store + this.#positions.initiative;
  }

  get run() {
    return this.#run;
  }

  #record(source: Source, event: Event) {
    if (source === "home" && event.type === "run.updated" && !event.data.botId) {
      this.#run = event.data.status === "running" ? event.data.id : undefined;
    }
    if (!this.#view || source === "store") return;
    if (event.type === "message.created") {
      check(!this.#messages.has(event.data.id));
      this.#messages.add(event.data.id);
    }
    const run = event.type === "run.updated" ? event.data.id : "runId" in event.data && event.data.runId;
    if (!run) return;
    const previous = this.#runs.get(run);
    check(!previous || previous === source);
    if (source === "initiative" && event.type === "run.updated") check(!previous);
    this.#runs.set(run, source);
  }

  #fingerprint(id: number, source: Source, event: Event) {
    if (source !== "initiative") return hash(id, source, event);
    check(this.#view);
    const sequence = this.#view.sequence(event.id);
    return hash(id, source, event, sequence, sequence === this.#view.sequence(event.id + 1));
  }

  #verifyPositions(length: unknown, target: Positions) {
    const rows = this.#db.prepare("SELECT id, source, position FROM feed_events ORDER BY id");
    for (const row of rows.iterate()) {
      check(row.id === this.length + 1);
      const source = row.source;
      check(source === "home" || source === "store" || source === "initiative");
      const position = this.#positions.initiative;
      if (position && this.#view?.sequence(position) === this.#view?.sequence(position + 1)) {
        check(source === "initiative");
      }
      this.#positions[source]++;
      check(row.position === this.#positions[source] && row.position <= target[source]);
    }
    check(length === this.length);
    const position = this.#positions.initiative;
    if (position) check(this.#view!.sequence(position) !== this.#view!.sequence(position + 1));
  }

  #verifyPrefix(target: Positions) {
    this.#messages.clear();
    this.#runs.clear();
    const store = this.#storeView(target.store, this.length);
    for (let after = 0; after < this.length; after += pageSize) {
      this.#page(after, Math.min(pageSize, this.length - after), target, store, true);
    }
  }

  #storeView(last: number, count: number): StoreView {
    const { store } = this.#readers;
    if (!last || count <= pageSize) return { last, reader: store };
    const reader = store.contiguousSnapshot();
    check(reader.lastId() === last);
    return { last, reader };
  }

  #batch(source: Source, after: number, count: number, target: Positions, store: StoreView) {
    const last = source === "store" ? store.last : target[source];
    const reader = { home: this.#readers.home, store: store.reader, initiative: this.#view }[source];
    check(reader);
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
      const events = this.#batch(source, after, Math.min(pageSize, last - after), target, store);
      for (const event of events) {
        const id = this.length + 1;
        insert.run(id, source, event.id, this.#fingerprint(id, source, event));
        this.#record(source, event);
        this.#positions[source] = event.id;
      }
    }
    check(this.#db.prepare("UPDATE feed_state SET length=? WHERE id=1").run(this.length).changes === 1);
  }

  capture() {
    this.#verifyFile();
    const previous = this.#view;
    this.#view = this.#readers.initiative?.snapshot();
    const target = targets(this.#readers, this.#view);
    const source = tail(this.#positions, target);
    if (!source && this.#view === previous) return;
    this.#verifyPrefix(target);
    if (!source) return;
    this.#db.exec("BEGIN EXCLUSIVE");
    this.#append(source, target);
    this.#db.exec("COMMIT");
  }

  verifyNotice(source: Source, input: Event) {
    const event = fact(input, source, input.id);
    const row = this.#db.prepare("SELECT id, fingerprint FROM feed_events WHERE source=? AND position=?").get(source, event.id);
    check(row && row.fingerprint === hash(row.id, source, event));
  }

  #page(after: number, count: number, target: Positions, store: StoreView, verify = false) {
    const rows = this.#db.prepare("SELECT * FROM feed_events WHERE id > ? ORDER BY id LIMIT ?").all(after, count);
    check(rows.length === Math.min(count, this.length - after));
    const result: Event[] = [];
    for (const source of sources) {
      const selected = rows.filter(row => row.source === source);
      if (!selected.length) continue;
      const start = Number(selected[0]!.position) - 1;
      const events = this.#batch(source, start, selected.length, target, store);
      for (const [index, row] of selected.entries()) {
        const event = events[index]!;
        const id = Number(row.id);
        check(row.position === event.id && row.fingerprint === this.#fingerprint(id, source, event));
        if (verify) this.#record(source, event);
        result[id - after - 1] = { ...event, id };
      }
    }
    return result;
  }

  *pages(after: number, limit: number) {
    const end = Math.min(this.length, after + limit);
    const store = this.#storeView(this.#positions.store, end - after);
    while (after < end) {
      const count = Math.min(pageSize, end - after);
      yield this.#page(after, count, this.#positions, store);
      after += count;
    }
  }

  close() {
    this.#db.close();
  }
}
