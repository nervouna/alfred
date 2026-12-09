// The friction ledger, in $STATE_DIR/friction.json, which only this store writes: the cases where something went wrong for
// the owner, found once a day by a model reading what the owner and Alfred said (src/friction/), kept for good. It also
// holds how far the event log has been read (`readTo`), which moves only in the write that stores the records of that
// reading. The ledger quotes private conversations, so it lives beside the other state and never in the workspace or
// under workbench/, and its schema is not part of the app's contract: it appends no events. Nothing here, and nothing in
// Alfred, acts on a record.

import path from "node:path";
import { z } from "zod";

import { BotIdSchema } from "../api/schema.ts";
import { log } from "../log.ts";
import { newRunId } from "../runs.ts";
import { STATE_DIR, readJson, writeJson } from "../store.ts";

export const FRICTION_FILE = path.join(STATE_DIR, "friction.json");
/** The records the owner had deleted, kept so that one can be put back by hand. Only `FrictionStore.remove` writes it. */
export const FRICTION_DELETED_FILE = path.join(STATE_DIR, "friction-deleted.json");

export const MAX_WHAT_CHARS = 200;
export const MAX_WANTED_CHARS = 200;
export const MAX_QUOTES = 3;
export const MAX_QUOTE_CHARS = 300;
export const MAX_FACTS = 3;

/** What went wrong, as a signal: the first example of each is in the prompt (src/friction/generate.ts). */
export const SIGNALS = ["corrected", "repeated", "stopped", "failed", "declined", "cancelled", "rejected", "cannot", "checked", "broken-off", "complained", "gap", "other"] as const;
export const SignalSchema = z.enum(SIGNALS);
export type Signal = z.infer<typeof SignalSchema>;

/** Each signal's short Chinese name, as the owner reads it on a card. */
export const SIGNAL_NAMES: Record<Signal, string> = {
  corrected: "纠正",
  repeated: "重复",
  stopped: "中止",
  failed: "失败",
  declined: "拒绝",
  cancelled: "取消",
  rejected: "否决",
  cannot: "做不到",
  checked: "核对",
  "broken-off": "半句话",
  complained: "抱怨",
  gap: "缺口",
  other: "其他",
};

/** Owner additions stored before this instant could not carry a signal of the owner's choosing. */
const EARLY_ADDITIONS_BEFORE = "2026-12-04T12:00:00.000Z";

const chars = (text: string): number => Array.from(text).length;
export const IdSchema = z.string().regex(/^[2-9a-hjkmnp-z]{6}$/, "must be a six-character id");
const IsoSchema = z.iso.datetime();
/** One sentence of text: not blank, at most `max` characters. */
const sentence = (max: number) =>
  z
    .string()
    .refine((text) => text.trim() !== "", "must not be blank")
    .refine((text) => chars(text) <= max, `must be at most ${max} characters`);

/** One sentence on what went wrong. */
export const WhatSchema = sentence(MAX_WHAT_CHARS);

/** The owner's words from one of their messages. */
export const QuoteSchema = z.object({
  messageId: z.string().min(1).max(64),
  text: z
    .string()
    .refine((text) => text.trim() !== "", "must not be blank")
    .refine((text) => chars(text) <= MAX_QUOTE_CHARS, `must be at most ${MAX_QUOTE_CHARS} characters`),
});
export type Quote = z.infer<typeof QuoteSchema>;

/** The owner's judgement of a record, with the time they gave it. Nothing calls the store's `mark` yet. */
export const VerdictSchema = z.object({ value: z.enum(["right", "wrong"]), at: IsoSchema });
export type Verdict = z.infer<typeof VerdictSchema>;

export const FrictionRecordSchema = z.object({
  id: IdSchema,
  foundAt: IsoSchema,
  /** A record the reading found, or one the owner added. */
  source: z.enum(["reading", "owner"]),
  signal: SignalSchema,
  /** One sentence in Simplified Chinese on what went wrong. */
  what: WhatSchema,
  /** One sentence on what would have been right. */
  wanted: sentence(MAX_WANTED_CHARS).optional(),
  quotes: z.array(QuoteSchema).max(MAX_QUOTES),
  /** Ids of the runs, questions or ideas the record rests on. */
  facts: z.array(z.string().min(1).max(64)).max(MAX_FACTS),
  /** The bot whose chat it happened in; left out for Alfred's. */
  botId: BotIdSchema.optional(),
  /** The first record of the same friction. */
  sameAs: IdSchema.optional(),
  verdict: VerdictSchema.optional(),
});
export type FrictionRecord = z.infer<typeof FrictionRecordSchema>;

/** A record before the store gives it an id, a time and its source. */
export type FrictionDraft = Omit<FrictionRecord, "id" | "foundAt" | "source" | "verdict">;

const LedgerSchema = z.object({ readTo: z.number().int().nonnegative().optional(), records: z.array(FrictionRecordSchema) });

/** A deleted record, with the instant it left the ledger. */
export const DeletedRecordSchema = FrictionRecordSchema.extend({ deletedAt: IsoSchema });
export type DeletedRecord = z.infer<typeof DeletedRecordSchema>;
const DeletedSchema = z.object({ records: z.array(DeletedRecordSchema) });

export interface FrictionStoreOptions {
  /** The ledger file. By default friction.json under the state directory. */
  file?: string;
  /** The file of deleted records. By default friction-deleted.json beside the ledger file. */
  deletedFile?: string;
  now?: () => Date;
}

/** Where a problem is, as a path and the check's code: never the value, which is the owner's text. */
function where(error: z.ZodError): string {
  const [issue] = error.issues;
  return `${issue?.path.map(String).join(".") ?? ""} ${issue?.code ?? "invalid"}`.trim();
}

/** A case the owner named, before the store gives it its id, time, source and verdict. The signal is required: nothing fills in one that was not given. The bot is the chat it was named in; left out for Alfred's, as a record of the reading is. */
export type OwnedDraft = Pick<FrictionRecord, "what" | "wanted" | "quotes" | "signal" | "botId">;

/**
 * Whether a case the owner named would be stored: the draft is checked against the schema as `addOwned` will store it,
 * so a caller can refuse it before asking the owner. Throws, with where it is wrong and never its text.
 */
export function checkOwnedDraft(draft: OwnedDraft): void {
  const checked = FrictionRecordSchema.safeParse({
    ...draft,
    id: "aaaaaa",
    foundAt: "2026-01-01T00:00:00.000Z",
    source: "owner",
    facts: [],
    verdict: { value: "right", at: "2026-01-01T00:00:00.000Z" },
  });
  if (!checked.success) throw new Error(`not a friction record: ${where(checked.error)}`);
}

export class FrictionStore {
  private readonly file: string;
  private readonly deletedFile: string;
  private readonly now: () => Date;
  /** Oldest first. */
  private all: FrictionRecord[];
  private through: number | undefined;
  /** Oldest first. */
  private deleted: DeletedRecord[];

  /** Reads the files and writes nothing, so a second process may open them while Alfred runs. */
  constructor({ file = FRICTION_FILE, deletedFile = path.join(path.dirname(file), path.basename(FRICTION_DELETED_FILE)), now = () => new Date() }: FrictionStoreOptions = {}) {
    this.file = file;
    this.deletedFile = deletedFile;
    this.now = now;
    this.deleted = loadDeleted(deletedFile);
    const loaded = loadLedger(file);
    this.all = loaded.records;
    this.through = loaded.readTo;
  }

  /** Every record, oldest first. */
  records(): FrictionRecord[] {
    return [...this.all];
  }

  get(id: string): FrictionRecord | undefined {
    return this.all.find((record) => record.id === id);
  }

  /** The last event the log has been read to; undefined before the first reading. */
  readTo(): number | undefined {
    return this.through;
  }

  /** The records found in the last `days` days, oldest first. */
  since(days: number): FrictionRecord[] {
    const from = this.now().getTime() - days * 86_400_000;
    return this.all.filter((record) => Date.parse(record.foundAt) >= from);
  }

  /**
   * Adds the drafts as records of the reading and moves `readTo`, in one write; nothing changes when it fails. A draft
   * that does not fit the schema is logged (where, never its text) and left out. A `sameAs` is stored as the first
   * record of that friction, and is dropped when no record has that id. `readTo` never moves back.
   */
  commit(drafts: FrictionDraft[], readTo: number): FrictionRecord[] {
    const stamp = this.now().toISOString();
    const taken = this.takenIds();
    const added: FrictionRecord[] = [];
    for (const draft of drafts) {
      const { sameAs, ...rest } = draft;
      const earlier = sameAs === undefined ? undefined : this.get(sameAs);
      const id = newRunId((candidate) => taken.has(candidate));
      const record = { ...rest, id, foundAt: stamp, source: "reading" as const, ...(earlier ? { sameAs: earlier.sameAs ?? earlier.id } : {}) };
      const checked = FrictionRecordSchema.safeParse(record);
      if (!checked.success) {
        log.error(`not adding a friction record: ${where(checked.error)}`);
        continue;
      }
      taken.add(id);
      added.push(checked.data);
    }
    this.save([...this.all, ...added], Math.max(readTo, this.through ?? 0));
    return added;
  }

  /**
   * Adds a case the owner named, from the owner's own words: source `owner`, the draft's signal and bot, counted as
   * right, with no facts. It moves nothing, `readTo` included. Throws, with where the draft is wrong and never its text,
   * when it does not fit the schema; nothing is written then.
   */
  addOwned(draft: OwnedDraft): FrictionRecord {
    checkOwnedDraft(draft);
    const stamp = this.now().toISOString();
    const taken = this.takenIds();
    const id = newRunId((candidate) => taken.has(candidate));
    const checked = FrictionRecordSchema.parse({ ...draft, id, foundAt: stamp, source: "owner", facts: [], verdict: { value: "right", at: stamp } });
    this.save([...this.all, checked], this.through);
    return checked;
  }

  /**
   * One-off, called once by Alfred's `start` after constructing the store (never by the constructor, so `friction` writes
   * nothing): every owner addition stored as `other` before 2026-12-04T12:00:00Z becomes `gap`. The instant is fixed
   * because additions before it could not carry a signal, and the owner has read them as gaps; later ones carry the
   * signal the owner confirmed. Writes nothing when no record matches, so a second start changes nothing. Returns how many
   * records it re-labelled.
   */
  relabelEarlyAdditions(): number {
    const early = (record: FrictionRecord) => record.source === "owner" && record.signal === "other" && Date.parse(record.foundAt) < Date.parse(EARLY_ADDITIONS_BEFORE);
    const count = this.all.filter(early).length;
    if (count === 0) return 0;
    this.save(
      this.all.map((record) => (early(record) ? { ...record, signal: "gap" as const } : record)),
      this.through,
    );
    log.info(`friction: re-labelled ${count} early additions as gap`);
    return count;
  }

  /** Moves `readTo` with no record: a reading that found nothing to read, or nothing that counts. */
  advance(readTo: number): void {
    this.commit([], readTo);
  }

  /** Sets the owner's verdict on a record, now. Undefined when there is no such record. */
  mark(id: string, value: Verdict["value"]): FrictionRecord | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const record: FrictionRecord = { ...current, verdict: { value, at: this.now().toISOString() } };
    this.save(
      this.all.map((candidate) => (candidate.id === id ? record : candidate)),
      this.through,
    );
    return record;
  }

  /**
   * Takes a record out of the ledger: it is first appended, with the instant, to the file of deleted records, and only
   * then is the ledger saved without it, so a failure of either write leaves no record lost (a failure of the first
   * leaves the ledger as it was). Undefined when there is no such record. The id is never given out again.
   */
  remove(id: string): DeletedRecord | undefined {
    const current = this.get(id);
    if (!current) return undefined;
    const gone: DeletedRecord = { ...current, deletedAt: this.now().toISOString() };
    const deleted = [...this.deleted.filter((record) => record.id !== id), gone];
    writeJson(this.deletedFile, { records: deleted });
    this.deleted = deleted;
    this.save(
      this.all.filter((record) => record.id !== id),
      this.through,
    );
    return gone;
  }

  /** The ids a new record must not take: those in the ledger and those of deleted records. */
  private takenIds(): Set<string> {
    return new Set([...this.all, ...this.deleted].map((record) => record.id));
  }

  /** The state is kept in memory only once the file is written. */
  private save(records: FrictionRecord[], readTo: number | undefined): void {
    writeJson(this.file, { ...(readTo === undefined ? {} : { readTo }), records });
    this.all = records;
    this.through = readTo;
  }
}

/**
 * The ledger in the file. A missing file holds none. A file that is not a ledger is an error: starting over would lose
 * the records. The error says where the file is wrong, never what it holds.
 */
function loadLedger(file: string): { records: FrictionRecord[]; readTo?: number } {
  let raw: unknown;
  try {
    raw = readJson<unknown>(file);
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    throw err;
  }
  if (raw === undefined) return { records: [] };
  const parsed = LedgerSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} is not a friction ledger: ${where(parsed.error)}`);
  return parsed.data;
}

/** The deleted records in the file. A missing file holds none; one that is not valid is an error, never written over. */
function loadDeleted(file: string): DeletedRecord[] {
  let raw: unknown;
  try {
    raw = readJson<unknown>(file);
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    throw err;
  }
  if (raw === undefined) return [];
  const parsed = DeletedSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} is not a file of deleted friction records: ${where(parsed.error)}`);
  return parsed.data.records;
}
