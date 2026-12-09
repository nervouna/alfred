// Auto mode in shadow (docs/agent.md, "Auto mode in shadow"; #543): behind ALFRED_AUTO_MODE=shadow, Alfred's own attended chat
// runs under the SDK's auto mode for the five tools of four card groups, which come off allowedTools, while each tool's own card
// still decides. The SDK has no record-only mode, so a classifier deny is a real refusal, with no card. This module holds the gap
// the SDK leaves: the setting, the cut list, the decisions log, the notice on a denial and the counts. A decision is recorded
// once per call: the tap where the card is answered (the `ask` the group's tools are given, by the card's header), or `none`
// when the call reached the tool and showed no card; a denial from the permission_denied frame and the result's
// permission_denials, joined by tool use id. The log holds no argument, card text, reason or anyone's words.

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";

import type { SDKMessage, SDKResultMessage, SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";

import { describeError, log } from "../log.ts";
import { WORKBENCH_STATE_DIR } from "../runs.ts";
import { shadowGroupOfGrant } from "./computer-access-tools.ts";
import type { AskOwner } from "./questions.ts";
import { confirmationTap } from "./task-tools.ts";

export const AUTO_MODE_VAR = "ALFRED_AUTO_MODE";
export type AutoMode = "off" | "shadow";
export const AUTO_DECISIONS_LOG = path.join(WORKBENCH_STATE_DIR, "auto-decisions.jsonl");

/** The card groups whose decisions are counted, and `other-profile` for a computer card that is not an `observe` grant, never counted. */
export const SHADOW_GROUPS = ["tasks", "bots", "ask", "computer"] as const;
export type ShadowGroup = (typeof SHADOW_GROUPS)[number] | "other-profile";
export type Verdict = "allow" | "deny" | "unchecked";
export type Tap = "confirm" | "decline" | "other" | "none";

/** One line of the decisions log: these six fields and nothing else. */
export interface AutoDecision {
  at: string;
  runId: string;
  group: ShadowGroup;
  verdict: Verdict;
  tap: Tap;
  /** Whether the run had used the local fallback classifier when the line was written. */
  fallback: boolean;
}

/** The tools that come off allowedTools in a shadow run, each with its group and the header its card has (bot_propose's depends on the bot existing). */
const SHADOW_TOOLS: Record<string, { group: (input: Record<string, unknown>) => ShadowGroup; header: (input: Record<string, unknown>, botExists: (id: string) => boolean) => string }> = {
  mcp__alfred__task_create: { group: () => "tasks", header: () => "新任务" },
  mcp__alfred__task_update: { group: () => "tasks", header: () => "改任务" },
  mcp__alfred__bot_propose: { group: () => "bots", header: (input, exists) => (typeof input.id === "string" && exists(input.id) ? "改 bot" : "新 bot") },
  mcp__alfred__bot_ask: { group: () => "ask", header: () => "问助手" },
  mcp__alfred__computer_access_propose: { group: (input) => shadowGroupOfGrant(input.profile), header: () => "电脑权限" },
};
export const SHADOW_TOOL_NAMES: readonly string[] = Object.keys(SHADOW_TOOLS);

/** The headers of the cards of the groups' tools: only an answer to one of these is a tap of a shadow decision. */
const GROUP_HEADERS: ReadonlySet<string> = new Set(["新任务", "改任务", "新 bot", "改 bot", "问助手", "电脑权限"]);

let refused: string | undefined;
/** The setting, read at each run so a change applies to the next one: unset or `off` is off, `shadow` is shadow, anything else is refused and is off. */
export function autoMode(): AutoMode {
  const raw = process.env[AUTO_MODE_VAR]?.trim() ?? "";
  if (raw === "" || raw === "off") return "off";
  if (raw === "shadow") return "shadow";
  if (refused !== raw) {
    refused = raw;
    log.error(`${AUTO_MODE_VAR}=${JSON.stringify(raw.slice(0, 40))} is refused: only off and shadow are known, so auto mode stays off`);
  }
  return "off";
}

/** At startup: says which mode Alfred's chat runs in, and refuses an unknown value with a clear line (it stays off). */
export function checkAutoMode(): void {
  if (autoMode() === "shadow") log.info(`${AUTO_MODE_VAR}=shadow: Alfred's attended chat runs in auto mode for ${SHADOW_TOOL_NAMES.join(", ")}; their cards still decide`);
}

/** The one line the owner gets when auto mode did not let a group's call through. Fixed text and the card's header only. */
export function denialNotice(header: string): string {
  return `自动判断没有放行这次「${header}」。要的话再说一遍。`;
}

/** Appends lines to the decisions log. Only the six fields are written, whatever the objects hold; a failed write is logged and never thrown. */
export function appendDecisions(lines: readonly AutoDecision[], file = AUTO_DECISIONS_LOG): void {
  if (!lines.length) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = lines.map((d) => JSON.stringify({ at: d.at, runId: d.runId, group: d.group, verdict: d.verdict, tap: d.tap, fallback: d.fallback })).join("\n");
    fs.appendFileSync(file, `${text}\n`);
  } catch (err) {
    log.error(`writing ${lines.length} auto mode decision(s) failed: ${describeError(err)}`);
  }
}

/** The lines of the decisions log that read as decisions; anything else is skipped. */
export function readDecisions(file = AUTO_DECISIONS_LOG): AutoDecision[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: AutoDecision[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line) as Partial<AutoDecision>;
      if (typeof d.at === "string" && typeof d.runId === "string" && typeof d.group === "string" && typeof d.verdict === "string" && typeof d.tap === "string") {
        out.push({ at: d.at, runId: d.runId, group: d.group, verdict: d.verdict, tap: d.tap, fallback: d.fallback === true });
      }
    } catch {
      // A torn last line is not a decision.
    }
  }
  return out;
}

export interface GroupCounts {
  group: ShadowGroup;
  allowConfirm: number;
  allowDecline: number;
  allowOther: number;
  allowNone: number;
  deny: number;
  unchecked: number;
  /** At least 10 allow pairs with a tap (确认 or 不要), and none of them 不要. Never for other-profile. */
  qualifies: boolean;
}

/** The pairs a group needs before it may move from card to classifier (the owner's rule of 2026-12-09 on #499). */
export const QUALIFYING_PAIRS = 10;

/** Counts per group: the four groups always, other-profile when it has a line. */
export function countDecisions(decisions: readonly AutoDecision[]): GroupCounts[] {
  const groups: ShadowGroup[] = [...SHADOW_GROUPS, ...(decisions.some((d) => d.group === "other-profile") ? (["other-profile"] as const) : [])];
  return groups.map((group) => {
    const of = decisions.filter((d) => d.group === group);
    const allow = (tap: Tap) => of.filter((d) => d.verdict === "allow" && d.tap === tap).length;
    const counts = {
      group,
      allowConfirm: allow("confirm"),
      allowDecline: allow("decline"),
      allowOther: allow("other"),
      allowNone: allow("none"),
      deny: of.filter((d) => d.verdict === "deny").length,
      unchecked: of.filter((d) => d.verdict === "unchecked").length,
    };
    return { ...counts, qualifies: group !== "other-profile" && counts.allowConfirm + counts.allowDecline >= QUALIFYING_PAIRS && counts.allowDecline === 0 };
  });
}

/** The `auto` command's output: counts only, one row per group, and whether it qualifies. */
export function decisionLines(decisions: readonly AutoDecision[]): string[] {
  const fallback = decisions.filter((d) => d.fallback).length;
  const head = `auto mode decisions: ${decisions.length}${fallback ? ` (${fallback} written in runs that used the local fallback classifier)` : ""}`;
  const cols = ["group", "allow+confirm", "allow+decline", "allow+other", "allow+none", "deny", "unchecked", "qualifies"];
  const rows = countDecisions(decisions).map((c) => {
    const pairs = c.allowConfirm + c.allowDecline;
    const qualifies = c.group === "other-profile" ? "never counted" : c.qualifies ? "yes" : c.allowDecline ? "no (an allow was declined)" : `no (${pairs} of ${QUALIFYING_PAIRS})`;
    return [c.group, c.allowConfirm, c.allowDecline, c.allowOther, c.allowNone, c.deny, c.unchecked, qualifies].map(String);
  });
  const widths = cols.map((col, i) => Math.max(col.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  return [head, line(cols), ...rows.map(line)];
}

/** What one call of a group's tool learned while it ran: the tap of its card, if it showed one. */
interface CallState {
  tap?: Tap;
}

/**
 * The decisions of one shadow run. `wrapTool` and `wrapAsk` record the calls that reached a tool and the taps of their cards,
 * `observe` and `result` the denials. Lines are held until the turn's result (whether a denial was unchecked, and whether the run
 * used the fallback classifier, are known only then) and written there and at `close`; after `close` a late line is written at once.
 * `notify` sends the owner the one-line notice of a denial, once per call.
 */
export class ShadowDecisions {
  private readonly calls = new AsyncLocalStorage<CallState>();
  private readonly pending: Omit<AutoDecision, "fallback">[] = [];
  /** The denied calls by tool use id, so that a frame and the result (or two results) make one line and one notice. */
  private readonly denied = new Map<string, Omit<AutoDecision, "fallback">>();
  /** The main thread's calls of a group's tool, by tool use id, with their input: a permission_denied frame carries none. */
  private readonly inputs = new Map<string, Record<string, unknown>>();
  /** Tool use ids of a subagent's calls: never a group's decision. */
  private readonly subagentCalls = new Set<string>();
  private fallback = false;
  private closed = false;
  readonly runId: string;
  private readonly notify: (text: string) => void;
  private readonly botExists: (id: string) => boolean;
  private readonly file: string;

  constructor(runId: string, notify: (text: string) => void = () => {}, botExists: (id: string) => boolean = () => false, file = AUTO_DECISIONS_LOG) {
    this.runId = runId;
    this.notify = notify;
    this.botExists = botExists;
    this.file = file;
  }

  /** A group's tool whose calls are recorded: one line per call that reaches the tool, with the tap of its card or `none`. Other tools pass as they are. */
  wrapTool<T extends SdkMcpToolDefinition<any>>(def: T): T {
    const name = `mcp__alfred__${def.name}`;
    const shadow = SHADOW_TOOLS[name];
    if (!shadow) return def;
    const handler: T["handler"] = (args, extra) => {
      const state: CallState = {};
      return this.calls.run(state, async () => {
        try {
          return await def.handler(args, extra);
        } finally {
          this.record({ group: shadow.group((args ?? {}) as Record<string, unknown>), verdict: "allow", tap: state.tap ?? "none" });
        }
      });
    };
    return { ...def, handler };
  }

  /** The `ask` a group's tools are given: the outcome is returned untouched, and the tap of a group's card is kept for the call. */
  wrapAsk(ask: AskOwner): AskOwner {
    return async (questions, signal) => {
      const outcome = await ask(questions, signal);
      const state = this.calls.getStore();
      const [card] = questions;
      if (state && card && questions.length === 1 && GROUP_HEADERS.has(card.header)) state.tap = confirmationTap(outcome, card);
      return outcome;
    };
  }

  /** Each message of the run's query: the main thread's calls of a group's tool, and permission_denied frames. */
  observe(m: SDKMessage): void {
    if (m.type === "assistant") {
      for (const block of m.message.content) {
        if (block.type !== "tool_use") continue;
        if (m.parent_tool_use_id) this.subagentCalls.add(block.id);
        else if (SHADOW_TOOLS[block.name]) this.inputs.set(block.id, (block.input ?? {}) as Record<string, unknown>);
      }
    } else if (m.type === "system" && m.subtype === "permission_denied") {
      if (m.agent_id) return;
      this.deny(m.tool_use_id, m.tool_name, undefined, false);
    }
  }

  /** A turn's result: its permission_denials join the frames by tool use id, then the held lines are written. */
  result(result: SDKResultMessage, fallback: boolean): void {
    for (const d of result.permission_denials ?? []) this.deny(d.tool_use_id, d.tool_name, d.tool_input, d.auto_mode_unchecked !== undefined);
    this.flush(fallback);
  }

  /** The run ended: what is held is written, and anything later is written at once. */
  close(fallback = this.fallback): void {
    this.flush(fallback);
    this.closed = true;
  }

  private deny(toolUseId: string, toolName: string, input: Record<string, unknown> | undefined, unchecked: boolean): void {
    const shadow = SHADOW_TOOLS[toolName];
    if (!shadow || this.subagentCalls.has(toolUseId)) return;
    const had = this.denied.get(toolUseId);
    if (had) {
      if (unchecked) had.verdict = "unchecked";
      return;
    }
    const args = input ?? this.inputs.get(toolUseId) ?? {};
    const line = this.record({ group: shadow.group(args), verdict: unchecked ? "unchecked" : "deny", tap: "none" });
    this.denied.set(toolUseId, line);
    const header = shadow.header(args, this.botExists);
    log.warn(`run ${this.runId}: auto mode did not let ${toolName} through (${unchecked ? "unchecked" : "denied"})`);
    try {
      this.notify(denialNotice(header));
    } catch (err) {
      log.warn(`the auto mode notice failed: ${describeError(err)}`);
    }
  }

  private record(decision: Pick<AutoDecision, "group" | "verdict" | "tap">): Omit<AutoDecision, "fallback"> {
    const line = { at: new Date().toISOString(), runId: this.runId, ...decision };
    if (this.closed) appendDecisions([{ ...line, fallback: this.fallback }], this.file);
    else this.pending.push(line);
    return line;
  }

  private flush(fallback: boolean): void {
    this.fallback ||= fallback;
    const lines = this.pending.splice(0).map((line) => ({ ...line, fallback: this.fallback }));
    appendDecisions(lines, this.file);
  }
}
