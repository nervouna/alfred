// Which issue covers each gap the owner marked right, and whether it is live: $STATE_DIR/friction-links.json, beside the
// ledger and never in it. Its only writer is the command line (`friction link`, `live`, `ask`, `unlink`), so the ledger keeps
// its one writer, FrictionStore, and a command works while Alfred runs. Alfred's process only reads the file, at each use
// (`readFrictionLinks`), and an older image ignores it. A record's id never changes and no record is deleted, so the id is a
// stable key; a record with no entry has the state `none`. The file is an object so that it can gain fields (what counts as
// a use of a live gap, the uses seen, the reaction) without touching friction.json.

import path from "node:path";
import { z } from "zod";

import { log } from "../log.ts";
import { STATE_DIR, readJson, writeJson } from "../store.ts";
import { IdSchema } from "./store.ts";
import type { FrictionRecord } from "./store.ts";

export const LINKS_FILE = path.join(STATE_DIR, "friction-links.json");

export const LINK_STATES = ["none", "asked", "filed", "live"] as const;
export type LinkState = (typeof LINK_STATES)[number];

const IsoSchema = z.iso.datetime();
export const LinkSchema = z
  .object({
    state: z.enum(["asked", "filed", "live"]),
    /** One or more issue numbers for `filed` and `live`; none for `asked`. */
    issues: z.array(z.number().int().positive()),
    askedAt: IsoSchema.optional(),
    filedAt: IsoSchema.optional(),
    liveAt: IsoSchema.optional(),
  })
  .refine((link) => (link.state === "asked" ? link.issues.length === 0 : link.issues.length > 0), "issues do not fit the state");
export type Link = z.infer<typeof LinkSchema>;

const LinksFileSchema = z.object({ links: z.record(IdSchema, LinkSchema) });

/** Where a problem is, as a path and the check's code: never the value, and never a key of the file that is not a record id. */
function where(error: z.ZodError): string {
  const [issue] = error.issues;
  const segments = (issue?.path ?? []).map((segment, i) => (i === 1 && !IdSchema.safeParse(segment).success ? "<key>" : String(segment)));
  return `${segments.join(".")} ${issue?.code ?? "invalid"}`.trim();
}

/** The links in the file. A missing file holds none; a file that is not JSON or does not fit throws, saying where and never what. */
function load(file: string): Map<string, Link> {
  let raw: unknown;
  try {
    raw = readJson<unknown>(file);
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    throw new Error(`${file} cannot be read`);
  }
  if (raw === undefined) return new Map();
  const parsed = LinksFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} is not a friction links file: ${where(parsed.error)}`);
  return new Map(Object.entries(parsed.data.links));
}

/**
 * The links for a reader inside Alfred's process, read afresh at each use. A file that cannot be read or does not fit counts
 * as no links, with one log line that says where it is wrong and never what it holds: it must not stop Alfred or fail a tool.
 */
export function readFrictionLinks(file: string = LINKS_FILE): Map<string, Link> {
  try {
    return load(file);
  } catch (err) {
    log.error(`friction links ignored: ${err instanceof Error ? err.message : "cannot be read"}`);
    return new Map();
  }
}

/** The writer of the links file: the command line's. A file that cannot be read or does not fit is an error, never written over. */
export class FrictionLinks {
  private readonly file: string;
  private readonly now: () => Date;
  private links: Map<string, Link>;

  constructor({ file = LINKS_FILE, now = () => new Date() }: { file?: string; now?: () => Date } = {}) {
    this.file = file;
    this.now = now;
    this.links = load(file);
  }

  get(id: string): Link | undefined {
    return this.links.get(id);
  }

  /** The state `filed` with those issues; said again it replaces the issues and keeps the instants already set. */
  link(id: string, issues: number[]): Link {
    const before = this.links.get(id);
    return this.put(id, { ...before, state: "filed", issues, filedAt: before?.filedAt ?? this.stamp() });
  }

  /** The state `live`, from `filed` only. */
  live(id: string): Link {
    const before = this.links.get(id);
    if (before?.state !== "filed") throw new Error(`record ${id} is ${before?.state ?? "none"}, not filed`);
    return this.put(id, { ...before, state: "live", liveAt: before.liveAt ?? this.stamp() });
  }

  /** The state `asked`: the gap waits for the owner's decision, with no issue. */
  ask(id: string): Link {
    const before = this.links.get(id);
    if (before && before.state !== "asked") throw new Error(`record ${id} is ${before.state}, with issues; unlink it first`);
    return this.put(id, { state: "asked", issues: [], askedAt: before?.askedAt ?? this.stamp() });
  }

  /** Removes the entry. Returns whether there was one. */
  unlink(id: string): boolean {
    if (!this.links.has(id)) return false;
    const next = new Map(this.links);
    next.delete(id);
    this.save(next);
    return true;
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private put(id: string, link: Link): Link {
    const checked = LinkSchema.parse(link);
    this.save(new Map(this.links).set(id, checked));
    return checked;
  }

  private save(next: Map<string, Link>): void {
    writeJson(this.file, { links: Object.fromEntries(next) });
    this.links = next;
  }
}

/** The gaps the owner marked right, oldest first (the ledger's order). */
export function rightGaps(records: FrictionRecord[]): FrictionRecord[] {
  return records.filter((record) => record.signal === "gap" && record.verdict?.value === "right");
}

export function stateOf(links: Map<string, Link>, id: string): LinkState {
  return links.get(id)?.state ?? "none";
}

export function countStates(records: FrictionRecord[], links: Map<string, Link>): Record<LinkState, number> {
  const counts: Record<LinkState, number> = { none: 0, asked: 0, filed: 0, live: 0 };
  for (const record of rightGaps(records)) counts[stateOf(links, record.id)]++;
  return counts;
}

/** The summary's line on the gaps marked right. An entry whose record is missing, is not a gap or is not marked right counts nowhere. */
export function gapsLine(records: FrictionRecord[], links: Map<string, Link>): string {
  const counts = countStates(records, links);
  return `gaps marked right: ${LINK_STATES.map((state) => `${state} ${counts[state]}`).join(", ")}`;
}

/** Why the record may not take a link, or undefined. The reason names the id and holds no text of a record. */
export function refusal(records: FrictionRecord[], id: string): string | undefined {
  if (!IdSchema.safeParse(id).success) return `${JSON.stringify(id.slice(0, 40))} is not a record id`;
  const record = records.find((candidate) => candidate.id === id);
  if (!record) return `no record ${id}`;
  if (record.signal !== "gap") return `record ${id} is not a gap`;
  if (record.verdict === undefined) return `record ${id} is not marked`;
  if (record.verdict.value !== "right") return `record ${id} is marked wrong`;
  return undefined;
}

/** One whole, positive issue number. */
export function parseIssue(text: string): number {
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error(`${JSON.stringify(text.slice(0, 40))} is not an issue number`);
  return Number(text);
}

/** What the owner reads for each state that has work behind it. */
export const OWNER_LABELS: Record<"asked" | "filed" | "live", string> = { asked: "等你决定", filed: "在做", live: "已上线" };
const OWNER_LIST_AT_MOST = 10;

/**
 * The message Alfred's code sends the owner on the gaps that are asked, filed or live: newest first, at most 10, one line
 * each with the record's `what` and the label, and a last line with how many more there are. No issue numbers. Undefined
 * when there is none. `escape` makes the record's text literal where it is shown.
 */
export function ownerGapMessage(records: FrictionRecord[], links: Map<string, Link>, escape: (text: string) => string = (text) => text): string | undefined {
  const covered = rightGaps(records)
    .reverse()
    .flatMap((record) => {
      const state = stateOf(links, record.id);
      return state === "none" ? [] : [`${escape(record.what)}：${OWNER_LABELS[state]}`];
    });
  if (covered.length === 0) return undefined;
  const lines = covered.slice(0, OWNER_LIST_AT_MOST);
  if (covered.length > OWNER_LIST_AT_MOST) lines.push(`还有 ${covered.length - OWNER_LIST_AT_MOST} 条。`);
  return lines.join("\n");
}

/** The commands that write the links. Each returns the line it prints or throws its refusal; nothing is written on a refusal. */
export function runLinkCommand(sub: string, args: string[], records: FrictionRecord[], links: FrictionLinks): string[] {
  const [id = "", ...rest] = args;
  if (!["link", "live", "ask", "unlink"].includes(sub)) throw new Error("usage: friction [link|live|ask|unlink <record> ... | gaps [state]]");
  if (sub === "link") {
    if (rest.length === 0) throw new Error("usage: friction link <record> <issue>...");
  } else if (args.length !== 1) throw new Error(`usage: friction ${sub} <record>`);
  if (sub === "unlink") {
    if (!IdSchema.safeParse(id).success) throw new Error(`${JSON.stringify(id.slice(0, 40))} is not a record id`);
    return [`${id} ${links.unlink(id) ? "unlinked" : "none (it had no entry)"}`];
  }
  const why = refusal(records, id);
  if (why) throw new Error(why);
  const issues = sub === "link" ? rest.map(parseIssue) : [];
  const link = sub === "link" ? links.link(id, issues) : sub === "live" ? links.live(id) : links.ask(id);
  return [`${id} ${link.state}${link.issues.length ? ` ${link.issues.map((n) => `#${n}`).join(" ")}` : ""}`];
}

/** `friction gaps [state]`: the gaps marked right, oldest first, with their text. For a development run on the host; its output goes nowhere else. */
export function listGaps(args: string[], records: FrictionRecord[], links: Map<string, Link>): string[] {
  const [only, ...extra] = args;
  if (extra.length || (only !== undefined && !(LINK_STATES as readonly string[]).includes(only))) throw new Error("usage: friction gaps [none|asked|filed|live]");
  return rightGaps(records)
    .filter((record) => only === undefined || stateOf(links, record.id) === only)
    .map((record) => {
      const link = links.get(record.id);
      const issues = link?.issues.length ? link.issues.map((n) => `#${n}`).join(",") : "-";
      return `${record.id} ${stateOf(links, record.id)} ${issues} ${record.what}${record.wanted === undefined ? "" : ` | ${record.wanted}`}`;
    });
}
