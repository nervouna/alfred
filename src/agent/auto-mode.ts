// Auto mode in shadow (docs/agent.md, "Auto mode in shadow"; #543): behind ALFRED_AUTO_MODE=shadow, Alfred's own attended chat
// runs under the SDK's auto mode for the five tools of four card groups, which come off allowedTools, while each tool's own card
// still decides. The SDK has no record-only mode, so a classifier deny is a real refusal, with no card. This module holds the gap
// the SDK leaves: the setting, the cut list, the decisions log, the notice on a denial and the counts. A decision is recorded
// once per call: the tap where the card is answered (the `ask` the group's tools are given, by the card's header), or `none`
// when the call reached the tool and showed no card; a denial from the permission_denied frame and the result's
// permission_denials, joined by tool use id. The log holds no argument, card text, reason or anyone's words.
//
// A group on the classifier (#568; ALFRED_AUTO_CLASSIFIER, only `tasks` so far): in a shadow run its tools show no card of their
// own. The classifier's allow runs the call with no card; a call it hands to canUseTool gets the tool's card there, and the tap
// decides (classifierCanUseTool); its deny is a refusal with the notice, as in shadow. A call asked through canUseTool is logged
// with verdict `ask` and that tap.

import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";

import type { CanUseTool, SDKMessage, SDKResultMessage, SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";

import type { Question } from "../api/schema.ts";

import { describeError, log } from "../log.ts";
import { WORKBENCH_STATE_DIR } from "../runs.ts";
import { shadowGroupOfGrant } from "./computer-access-tools.ts";
import { chatProvider } from "./config.ts";
import { denyPermissionPrompts } from "./questions.ts";
import type { AskOwner } from "./questions.ts";
import { confirmationTap, readConfirmation } from "./task-tools.ts";
import type { TaskCallCard } from "./task-tools.ts";

export const AUTO_MODE_VAR = "ALFRED_AUTO_MODE";
export type AutoMode = "off" | "shadow";
export const AUTO_DECISIONS_LOG = path.join(WORKBENCH_STATE_DIR, "auto-decisions.jsonl");

/** The card groups whose decisions are counted, and `other-profile` for a computer card that is not an `observe` grant, never counted. */
export const SHADOW_GROUPS = ["tasks", "bots", "ask", "computer"] as const;
export type ShadowGroup = (typeof SHADOW_GROUPS)[number] | "other-profile";
/** `ask`: a group on the classifier, whose call the classifier handed to canUseTool, where the card was shown. */
export type Verdict = "allow" | "deny" | "unchecked" | "ask";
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
/** The setting as ALFRED_AUTO_MODE names it: unset or `off` is off, `shadow` is shadow, anything else is refused and is off. */
function configuredAutoMode(): AutoMode {
  const raw = process.env[AUTO_MODE_VAR]?.trim() ?? "";
  if (raw === "" || raw === "off") return "off";
  if (raw === "shadow") return "shadow";
  if (refused !== raw) {
    refused = raw;
    log.error(`${AUTO_MODE_VAR}=${JSON.stringify(raw.slice(0, 40))} is refused: only off and shadow are known, so auto mode stays off`);
  }
  return "off";
}

/**
 * The mode Alfred's chat runs in, read at each run so a change applies to the next one. Only the chat runs in auto mode, so
 * this and the classifier's groups read the chat's profile (ALFRED_CHAT_PROVIDER, #603): the setting, except that on a provider
 * whose profile allows no group on the classifier it is `off` whatever the setting says (#586), and on one that allows only some
 * (#617) it is `shadow` only when ALFRED_AUTO_CLASSIFIER names at least one of them. The classifier would run on that provider's
 * model and decides what runs without the owner's tap; every other tool asks on its card.
 */
export function autoMode(): AutoMode {
  const mode = configuredAutoMode();
  if (mode !== "shadow") return mode;
  const allowed = chatProvider().classifierGroups;
  return allowed === "all" || classifierGroups().size > 0 ? "shadow" : "off";
}

export const CLASSIFIER_VAR = "ALFRED_AUTO_CLASSIFIER";
/** The groups that can leave their card for the classifier. The other groups stay on their cards until their own change. */
export const CLASSIFIER_GROUPS = ["tasks"] as const;
export type ClassifierGroup = (typeof CLASSIFIER_GROUPS)[number];
/** The tools of each group on the classifier: only these may get a card through canUseTool. */
const CLASSIFIER_TOOLS: Record<ClassifierGroup, readonly string[]> = { tasks: ["mcp__alfred__task_create", "mcp__alfred__task_update"] };

/** The groups ALFRED_AUTO_CLASSIFIER names, split into those on the classifier and the names refused (unknown, or not allowed on the chat's provider). */
function namedGroups(): { on: ReadonlySet<ClassifierGroup>; refused: string[]; raw: string } {
  const allowed = chatProvider().classifierGroups;
  const raw = process.env[CLASSIFIER_VAR]?.trim() ?? "";
  const names = raw.split(/[\s,]+/).filter(Boolean);
  const on = new Set<ClassifierGroup>();
  const refused: string[] = [];
  for (const name of names) {
    const known = (CLASSIFIER_GROUPS as readonly string[]).includes(name);
    if (known && (allowed === "all" || (allowed as readonly string[]).includes(name))) on.add(name as ClassifierGroup);
    else refused.push(name);
  }
  return { on, refused, raw };
}

let refusedGroups: string | undefined;
/**
 * The groups switched from their card to the classifier, read at each run: a comma- or space-separated list of names. Unset or
 * empty is none. A name that is not in CLASSIFIER_GROUPS, or that the chat provider's profile does not allow (#617), is refused
 * with a log line (once per value) and ignored; its group stays on its card. It applies only in a shadow run (agentOptions).
 */
export function classifierGroups(): ReadonlySet<ClassifierGroup> {
  const { on, refused, raw } = namedGroups();
  const key = `${chatProvider().name} ${raw}`;
  if (refused.length && refusedGroups !== key) {
    refusedGroups = key;
    log.error(`${CLASSIFIER_VAR}: ${refused.map((name) => JSON.stringify(name.slice(0, 40))).join(", ")} refused and ignored on provider ${chatProvider().name}: only ${[...allowedGroups()].join(", ") || "no group"} can leave its card, so the group stays on its card`);
  }
  return on;
}

/** The groups the chat provider's profile allows on the classifier and that exist. */
function allowedGroups(): readonly ClassifierGroup[] {
  const allowed = chatProvider().classifierGroups;
  return allowed === "all" ? CLASSIFIER_GROUPS : allowed;
}

/**
 * The tools that come off allowedTools in a shadow run: all five on a provider that allows every group; otherwise only the tools
 * of the groups both allowed and named, so every other tool keeps its card and the classifier never judges it.
 */
export function classifierTools(): readonly string[] {
  return chatProvider().classifierGroups === "all" ? SHADOW_TOOL_NAMES : [...classifierGroups()].flatMap((group) => CLASSIFIER_TOOLS[group]);
}

/** At startup: says which mode Alfred's chat runs in, refuses an unknown value with a clear line (it stays off), and says when the provider overrides the setting. */
export function checkAutoMode(): void {
  const provider = chatProvider();
  const { on, refused } = namedGroups();
  if (provider.classifierGroups !== "all") {
    const allowed = allowedGroups();
    if (configuredAutoMode() !== "shadow" && !process.env[CLASSIFIER_VAR]?.trim()) return;
    const refusedText = refused.length ? `; ${refused.join(", ")} ${refused.length === 1 ? "is" : "are"} not allowed there and ignored` : "";
    if (autoMode() === "shadow") {
      log.info(`${AUTO_MODE_VAR}=shadow on provider ${provider.name}: the classifier judges only ${[...on].join(", ")}; the other cards stay${refusedText}`);
    } else {
      log.info(`${AUTO_MODE_VAR} and ${CLASSIFIER_VAR} are overridden: on provider ${provider.name} the classifier may judge only ${allowed.join(", ") || "no group"}, and none is named in a shadow run, so auto mode is off and every tool asks on its card${refusedText}`);
    }
    return;
  }
  const groups = classifierGroups();
  if (autoMode() === "shadow") {
    log.info(`${AUTO_MODE_VAR}=shadow: Alfred's attended chat runs in auto mode for ${SHADOW_TOOL_NAMES.join(", ")}; their cards still decide${groups.size ? `, except for the groups on the classifier: ${[...groups].join(", ")}` : ""}`);
  } else if (groups.size) {
    log.info(`${CLASSIFIER_VAR} names ${[...groups].join(", ")}, but ${AUTO_MODE_VAR} is not shadow, so every card stays`);
  }
}

/** Whether a tool is one of a group on the classifier: only its calls get a card through canUseTool, and show none of their own. */
export function onClassifier(groups: ReadonlySet<ClassifierGroup>, toolName: string): boolean {
  return [...groups].some((group) => CLASSIFIER_TOOLS[group].includes(toolName));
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

/**
 * The `auto` command's output: counts only, one row per group, and whether it qualifies. A group on the classifier (`classifier`,
 * by default the setting's groups when ALFRED_AUTO_MODE is shadow) is marked so, and its lines do not count toward the threshold; then, or when the log has any, an `ask`
 * column counts the calls asked through canUseTool.
 */
export function decisionLines(decisions: readonly AutoDecision[], classifier: ReadonlySet<string> = autoMode() === "shadow" ? classifierGroups() : new Set()): string[] {
  const fallback = decisions.filter((d) => d.fallback).length;
  const head = `auto mode decisions: ${decisions.length}${fallback ? ` (${fallback} written in runs that used the local fallback classifier)` : ""}`;
  const asked = classifier.size > 0 || decisions.some((d) => d.verdict === "ask");
  const cols = ["group", "allow+confirm", "allow+decline", "allow+other", "allow+none", "deny", "unchecked", ...(asked ? ["ask"] : []), "qualifies"];
  const rows = countDecisions(decisions).map((c) => {
    const pairs = c.allowConfirm + c.allowDecline;
    const qualifies = classifier.has(c.group) ? "on the classifier (not counted)" : c.group === "other-profile" ? "never counted" : c.qualifies ? "yes" : c.allowDecline ? "no (an allow was declined)" : `no (${pairs} of ${QUALIFYING_PAIRS})`;
    const ask = decisions.filter((d) => d.group === c.group && d.verdict === "ask").length;
    return [c.group, c.allowConfirm, c.allowDecline, c.allowOther, c.allowNone, c.deny, c.unchecked, ...(asked ? [ask] : []), qualifies].map(String);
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
  /** Tool use ids of calls asked through canUseTool: logged there, so a denial of one is the owner's answer, with no line or notice. */
  private readonly askedCalls = new Set<string>();
  /** Confirmed calls asked through canUseTool that have not reached their tool yet, by tool and input: the tool then logs nothing. */
  private readonly askedConfirmed = new Map<string, number>();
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
          const input = (args ?? {}) as Record<string, unknown>;
          if (!this.takeAsked(name, input)) this.record({ group: shadow.group(input), verdict: "allow", tap: state.tap ?? "none" });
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

  /**
   * A call of a group on the classifier asked through canUseTool, with the tap there: one line with verdict `ask`. A denial of it
   * is the owner's answer (no second line, no notice), and once confirmed its tool logs nothing when it runs.
   */
  asked(toolName: string, toolUseId: string, input: Record<string, unknown>, tap: Tap): void {
    const shadow = SHADOW_TOOLS[toolName];
    if (!shadow) return;
    this.askedCalls.add(toolUseId);
    this.record({ group: shadow.group(input), verdict: "ask", tap });
    if (tap === "confirm") {
      const key = callKey(toolName, input);
      this.askedConfirmed.set(key, (this.askedConfirmed.get(key) ?? 0) + 1);
    }
  }

  /** A call canUseTool refused before any card (input that does not parse): the agent is told why, so its denial gets no line or notice. */
  refusedInput(toolUseId: string): void {
    this.askedCalls.add(toolUseId);
  }

  private takeAsked(toolName: string, input: Record<string, unknown>): boolean {
    const key = callKey(toolName, input);
    const count = this.askedConfirmed.get(key) ?? 0;
    if (!count) return false;
    if (count === 1) this.askedConfirmed.delete(key);
    else this.askedConfirmed.set(key, count - 1);
    return true;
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
    if (!shadow || this.subagentCalls.has(toolUseId) || this.askedCalls.has(toolUseId)) return;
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

/** A call by its tool and input with keys sorted, so a call asked through canUseTool and the same call at its tool match. */
function callKey(toolName: string, input: unknown): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : value;
  return `${toolName} ${JSON.stringify(sorted(input))}`;
}

/**
 * canUseTool for a shadow run with groups on the classifier (#568). A call of such a group's tool that the classifier handed here
 * gets the card the tool would show today (`cardOf`), asked through `ask`, and the tap decides: 确认 allows it, and the tool shows
 * no card of its own; anything else denies it with what the agent is told today. A call that would show no card is let through
 * to the tool's own checks. Every other call, a subagent's and another server's, is denied by denyPermissionPrompts, as today.
 */
export function classifierCanUseTool(opts: {
  groups: ReadonlySet<ClassifierGroup>;
  cardOf: (toolName: string, input: Record<string, unknown>) => TaskCallCard | undefined;
  ask: AskOwner;
  decisions: ShadowDecisions;
  signal?: AbortSignal;
}): CanUseTool {
  return async (toolName, input, options) => {
    const ours = !options.mcpServer || (options.mcpServer.source === "sdk" && options.mcpServer.name === "alfred");
    const found = !options.agentID && ours && onClassifier(opts.groups, toolName) ? opts.cardOf(toolName, input) : undefined;
    if (!found) return denyPermissionPrompts(toolName, input, options);
    if ("invalid" in found) {
      opts.decisions.refusedInput(options.toolUseID);
      return { behavior: "deny", message: `${toolName} input is invalid: ${found.invalid}.` };
    }
    if (!found.card) return { behavior: "allow", updatedInput: input };
    const card: Question = found.card;
    const signal = opts.signal ? AbortSignal.any([opts.signal, options.signal]) : options.signal;
    const outcome = await opts.ask([card], signal);
    const tap = confirmationTap(outcome, card);
    opts.decisions.asked(toolName, options.toolUseID, found.args, tap);
    const reading = readConfirmation(outcome, card, found.unchanged);
    // The tool gets the input the card showed, never the raw one: a field that was no change when the card was drawn (an
    // `active` on a task the owner then paused) must not apply after the tap.
    if (reading.confirmed) return { behavior: "allow", updatedInput: found.args, decisionClassification: "user_temporary" };
    return { behavior: "deny", message: reading.message, decisionClassification: "user_reject" };
  };
}
