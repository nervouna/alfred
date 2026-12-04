// What one reading for friction is given (collectFriction): the owner's words and the facts in the event log, never a tool
// call, a tool result, a fetched page or a file, and never a message of Alfred's code that is no run's (a watcher's hit
// carries fetched text; a notice or a slash command's reply is not conversation). The events after `readTo` are new; the
// 24 hours before them are context, already read, so the model can tell what a new message reacts to. Only the owner's words
// in the new part and the facts in the new part can start a record (see keepRecords in generate.ts). Everything here is
// text of the owner's private conversations: it goes to the prompt and nowhere else, and the counts alone go to the log.

import { DECLINE } from "../agent/task-tools.ts";
import type { Event } from "../api/schema.ts";
import type { EventLog } from "../events.ts";
import { localDate, localStamp } from "../files.ts";
import { oneLine, tagEscaper } from "../ideas/generate.ts";

const DAY_MS = 86_400_000;
/** Without a `readTo`, the events of this long are new; the same long before the new part is context. */
export const READ_MS = DAY_MS;
export const CONTEXT_MS = DAY_MS;
/** An owner's message is cut to this many characters. */
export const MAX_OWNER_CHARS = 2000;
/** Alfred's message is cut to this many characters. */
export const MAX_ALFRED_CHARS = 500;
/** The data in all: past it the oldest context goes first, then the oldest new messages. */
export const MAX_READ_CHARS = 40_000;
/** A card's text, a title and a note are cut to this many characters. */
const MAX_CARD_CHARS = 500;
const MAX_TITLE_CHARS = 80;
const MAX_NOTE_CHARS = 300;

/** Runs of these kinds are Alfred's own upkeep, not something that went wrong for the owner. */
const UPKEEP_KINDS = new Set(["scan", "ideas"]);
const ENDED_BADLY = new Set(["failed", "stopped", "lost"]);

export type Part = "context" | "new";

/** What an entry of the reading is: a message or a fact. `pos` is the id of the event it came from. */
interface Base {
  part: Part;
  pos: number;
  at: string;
  botId?: string;
}
export interface OwnerEntry extends Base {
  kind: "owner";
  id: string;
  text: string;
  /** The message was longer than MAX_OWNER_CHARS: `text` ends in the `…` that Alfred's code added, which the owner did not write. */
  cut?: true;
}
export interface AlfredEntry extends Base {
  kind: "alfred";
  id: string;
  runId: string;
  text: string;
}
export type Fact =
  | { fact: "run"; id: string; status: string; runKind: string; title: string }
  | { fact: "cancelled-question"; id: string; runId: string }
  | { fact: "declined-card"; id: string; runId: string; card: string }
  | { fact: "rejected-idea"; id: string; title: string; reason: string; note?: string };
export type FactEntry = Base & { kind: "fact" } & Fact;
export type Entry = OwnerEntry | AlfredEntry | FactEntry;

export interface FrictionInputs {
  /** The day of the reading (local) and the owner's time zone. */
  today: string;
  zone: string;
  /** The context and the new part, oldest first, after the cap. */
  entries: Entry[];
  /** The last event of the snapshot read: `readTo` becomes this once the records are stored. */
  through: number;
  /** What the cap left out of each part. */
  dropped: { context: number; new: number };
}

/** The tags of the prompt: text inside them cannot open or close one. */
export const FRICTION_TAGS = ["known-records", "already-read", "new"];
export const escapeTags = tagEscaper(FRICTION_TAGS);

/**
 * The entry as one line of the prompt; the size of an entry is the size of its line. `number` is the place of an owner's
 * message among the new ones (see numberedOwnerMessages): such a line carries it and not the event's own id, and nothing
 * else is numbered that way.
 */
export function renderEntry(entry: Entry, number?: number): string {
  const bot = entry.botId === undefined ? "" : ` bot=${entry.botId}`;
  const when = localStamp(new Date(entry.at));
  if (entry.kind === "owner") return `[owner ${number === undefined ? `id=${entry.id}` : `number=${number}`} at=${when}${bot}] ${escapeTags(entry.text)}`;
  if (entry.kind === "alfred") return `[alfred id=${entry.id} at=${when} run=${entry.runId}${bot}] ${escapeTags(entry.text)}`;
  const head = `[fact=${entry.fact} id=${entry.id} at=${when}${bot}`;
  switch (entry.fact) {
    case "run":
      return `${head} status=${entry.status} kind=${entry.runKind}] ${escapeTags(entry.title)}`;
    case "cancelled-question":
      return `${head} run=${entry.runId}]`;
    case "declined-card":
      return `${head} run=${entry.runId}] ${escapeTags(entry.card)}`;
    case "rejected-idea":
      return `${head} reason=${entry.reason}] ${escapeTags(entry.title)}${entry.note === undefined ? "" : ` | note: ${escapeTags(entry.note)}`}`;
  }
}

/** What the events say: a first terminal event of a run, a cancelled or declined card, a rejected idea, once each. */
function collect(events: Event[], inWindow: (event: Event) => Part | undefined): Entry[] {
  const entries: Entry[] = [];
  const cards = new Map<string, { texts: string[] }>();
  const done = new Set<string>();
  /** Each fact once, by its kind and id, at its first event; later events of the same run or question change nothing. */
  const once = (key: string): boolean => {
    if (done.has(key)) return false;
    done.add(key);
    return true;
  };
  for (const event of events) {
    const part = inWindow(event);
    switch (event.type) {
      case "question.asked":
        cards.set(event.data.id, { texts: event.data.questions.map((q) => q.question) });
        break;
      case "message.created": {
        const message = event.data;
        if (part === undefined) break;
        const base = { part, pos: event.id, at: event.at, ...(message.botId === undefined ? {} : { botId: message.botId }) };
        if (message.direction === "in") {
          const text = oneLine(message.text, MAX_OWNER_CHARS);
          const cut = Array.from(message.text.replace(/\s+/g, " ").trim()).length > MAX_OWNER_CHARS;
          if (text !== "") entries.push({ ...base, kind: "owner", id: message.id, text, ...(cut ? { cut: true as const } : {}) });
        } else if (message.runId) {
          // An outbound message without a run id is not a run's words: a notice, or a watcher's hit carrying fetched text.
          const text = oneLine(message.text, MAX_ALFRED_CHARS);
          if (text !== "") entries.push({ ...base, kind: "alfred", id: message.id, runId: message.runId, text });
        }
        break;
      }
      case "run.updated": {
        const run = event.data;
        if (!ENDED_BADLY.has(run.status) || UPKEEP_KINDS.has(run.kind) || !once(`run:${run.id}`) || part === undefined) break;
        entries.push({
          part,
          pos: event.id,
          at: event.at,
          ...(run.botId === undefined ? {} : { botId: run.botId }),
          kind: "fact",
          fact: "run",
          id: run.id,
          status: run.status,
          runKind: run.kind,
          title: oneLine(run.title, MAX_TITLE_CHARS),
        });
        break;
      }
      case "question.answered": {
        const answered = event.data;
        const base = { pos: event.id, at: event.at, ...(answered.botId === undefined ? {} : { botId: answered.botId }), kind: "fact" as const };
        if (answered.cancelled) {
          if (once(`cancelled:${answered.id}`) && part !== undefined) entries.push({ ...base, part, fact: "cancelled-question", id: answered.id, runId: answered.runId });
          break;
        }
        const declined = (cards.get(answered.id)?.texts ?? []).filter((text) => answered.answers[text] === DECLINE);
        // A card answered with the decline label, whichever card: the answers map a question's text to its answer.
        const declinedAny = declined.length > 0 || Object.values(answered.answers).includes(DECLINE);
        if (declinedAny && once(`declined:${answered.id}`) && part !== undefined) {
          entries.push({ ...base, part, fact: "declined-card", id: answered.id, runId: answered.runId, card: oneLine(declined.join(" / "), MAX_CARD_CHARS) || "(the card's text is not in the log)" });
        }
        break;
      }
      case "idea.updated": {
        const idea = event.data;
        if (idea.state !== "rejected" || !once(`idea:${idea.id}`) || part === undefined) break;
        entries.push({
          part,
          pos: event.id,
          at: event.at,
          kind: "fact",
          fact: "rejected-idea",
          id: idea.id,
          title: oneLine(idea.title, MAX_TITLE_CHARS),
          reason: idea.rejection?.reason ?? "not-interested",
          ...(idea.rejection?.note === undefined ? {} : { note: oneLine(idea.rejection.note, MAX_NOTE_CHARS) }),
        });
        break;
      }
      default:
        break;
    }
  }
  return entries;
}

/**
 * Reads what a reading is given. `readTo` is how far the log has been read, if it has; without it the events of the last 24
 * hours are new. The 24 hours before the new part are context. The data past MAX_READ_CHARS is cut from the oldest context,
 * then from the oldest new messages, then from the oldest new facts. Writes nothing.
 */
export function collectFriction({ events, readTo, now = () => new Date() }: { events: Pick<EventLog, "readSince">; readTo?: number; now?: () => Date }): FrictionInputs {
  const current = now();
  const all = events.readSince(0, Number.POSITIVE_INFINITY);
  const through = all.at(-1)?.id ?? readTo ?? 0;
  const isNew = (event: Event): boolean => (readTo === undefined ? Date.parse(event.at) >= current.getTime() - READ_MS : event.id > readTo);
  const firstNew = all.find(isNew);
  const contextFrom = firstNew === undefined ? Number.POSITIVE_INFINITY : Date.parse(firstNew.at) - CONTEXT_MS;
  const windowOf = (event: Event): Part | undefined => {
    if (isNew(event)) return "new";
    return firstNew !== undefined && event.id < firstNew.id && Date.parse(event.at) >= contextFrom ? "context" : undefined;
  };
  const entries = collect(all, windowOf).sort((a, b) => a.pos - b.pos);

  // Over the cap, the oldest context goes first, then the oldest new messages, then the oldest new facts.
  const order = [
    ...entries.filter((entry) => entry.part === "context"),
    ...entries.filter((entry) => entry.part === "new" && entry.kind !== "fact"),
    ...entries.filter((entry) => entry.part === "new" && entry.kind === "fact"),
  ];
  const sizes = new Map(entries.map((entry) => [entry, Array.from(renderEntry(entry)).length + 1]));
  let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const cut = new Set<Entry>();
  for (const entry of order) {
    if (total <= MAX_READ_CHARS) break;
    total -= sizes.get(entry) ?? 0;
    cut.add(entry);
  }
  const kept = entries.filter((entry) => !cut.has(entry));
  return {
    today: localDate(current),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    entries: kept,
    through,
    dropped: { context: [...cut].filter((entry) => entry.part === "context").length, new: [...cut].filter((entry) => entry.part === "new").length },
  };
}

/** The owner's messages of the new part, oldest first: what a quote may name, by its place in this list counted from 1. */
export function numberedOwnerMessages(inputs: FrictionInputs): OwnerEntry[] {
  return inputs.entries.filter((entry): entry is OwnerEntry => entry.kind === "owner" && entry.part === "new");
}

/** The facts of the new part, by id: what can start a record without a quote. */
export function newFacts(inputs: FrictionInputs): Map<string, FactEntry> {
  return new Map(inputs.entries.filter((entry): entry is FactEntry => entry.kind === "fact" && entry.part === "new").map((entry) => [entry.id, entry]));
}

/** Every fact given, new or context: the ids a record may name. */
export function givenFacts(inputs: FrictionInputs): Set<string> {
  return new Set(inputs.entries.filter((entry) => entry.kind === "fact").map((entry) => entry.id));
}

/** Whether the reading has anything that could start a record: an owner's message or a fact in the new part. */
export function hasNews(inputs: FrictionInputs): boolean {
  return inputs.entries.some((entry) => entry.part === "new" && entry.kind !== "alfred");
}

/** The counts the log says about what was read: never its text. */
export function describeInputs(inputs: FrictionInputs): string {
  const count = (part: Part, kind: Entry["kind"]) => inputs.entries.filter((entry) => entry.part === part && entry.kind === kind).length;
  return (
    `new owner=${count("new", "owner")} alfred=${count("new", "alfred")} facts=${count("new", "fact")}, ` +
    `context owner=${count("context", "owner")} alfred=${count("context", "alfred")} facts=${count("context", "fact")}, ` +
    `cut context=${inputs.dropped.context} new=${inputs.dropped.new}, through event ${inputs.through}`
  );
}
