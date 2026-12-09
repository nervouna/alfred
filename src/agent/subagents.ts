// Subagent guard rails and tracking. Which agent type or model an Agent call
// uses follows the SDK; this module enforces the boundaries on every call
// instead: the task admits or queues background calls (background.ts), nested
// ones included, and every subagent (roles, built-in agent types, plugin agents,
// forked skills) gets the shared rules and stays away from memory, skills,
// workspace rules and the user. It also follows which foreground subagents run.

import type { HookCallbackMatcher, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { BOTS_DIR, botHome } from "../bots/home.ts";
import { TRASH_DIR } from "../documents/trash.ts";
import { log } from "../log.ts";
import { SUBAGENT_RULES } from "./config.ts";
import { readOnlyWrite } from "./guard.ts";
import type { ReadOnlyPaths, WriteScope } from "./guard.ts";
import { RULES_FILE } from "./rules.ts";
import { SKILLS_DIR } from "./skills.ts";
import { BOT_PROPOSAL_TOOL_NAMES } from "./bot-proposal-tools.ts";
import { BOT_ASK_TOOL_NAMES } from "./bot-ask-tool.ts";
import { FRICTION_TOOL_NAMES } from "./friction-tools.ts";
import { TASK_TOOL_NAMES } from "./task-tools.ts";
import { WATCHER_TOOL_NAMES } from "./watcher-tools.ts";
import { COMPUTER_ACCESS_TOOL_NAMES } from "./computer-access-tools.ts";
import { COMPUTER_EXEC_TOOL_NAMES } from "./computer-exec-tools.ts";
import { QUIET_TOOL_NAMES, SPEND_TOOL_NAMES } from "./tools.ts";

const AGENT_TOOL = "Agent";
const DELIVER_TOOL = "mcp__alfred__deliver";
const REPLY_TOOL = "mcp__alfred__reply_annotation";
/** The agent type the SDK uses for an Agent call that names none. */
export const DEFAULT_AGENT_TYPE = "general-purpose";

/**
 * The input an Agent call runs with: as the agent wrote it, with the background
 * made explicit (the SDK's default), so admission knows which calls take a slot.
 */
export function checkAgentCall(input: Record<string, unknown>): Record<string, unknown> {
  return { ...input, run_in_background: input.run_in_background !== false };
}

/** An Agent call from the main thread or a subagent, after checkAgentCall. */
export interface AgentCall {
  toolUseId: string;
  /** The agent type: a role, a built-in type or a plugin's. */
  role: string;
  /** The model the call asks for, overriding its type's default. */
  model?: string;
  description: string;
  prompt: string;
  background: boolean;
}

/** The task's say on Agent calls: undefined lets one start, a reason denies it (and is relayed to the agent). */
export interface AgentAdmission {
  admit(call: AgentCall): string | undefined;
  failedToStart(toolUseId: string, error: string): void;
}

/**
 * The say on Agent calls of a run nobody watches (a scheduled task): foreground subagents work as in chat, but the
 * run ends with its report and would cut a background subagent short, so those are denied with a reason the
 * agent can act on.
 */
export const unattendedAdmission: AgentAdmission = {
  admit: (call) =>
    call.background
      ? "This run is unattended, so background subagents are not available. Call the Agent tool again with run_in_background: false and wait for the result."
      : undefined,
  failedToStart() {},
};

/** What only Alfred's main thread changes, and only when the owner asks: long-term memory, skills and the workspace rules files. */
export const PROTECTED_PATHS: ReadOnlyPaths = { dirs: ["memory", SKILLS_DIR], names: [RULES_FILE] };

/**
 * Where a run may write (#274, "Who writes where"), given whose run it is. Alfred's chat writes everywhere but the other bots'
 * homes; Alfred's unattended runs add what PROTECTED_PATHS holds; a bot's chat writes only its home, memory/ and .trash/, and
 * never skills/ or an ALFRED.md outside its home. The guard applies it to the run's own thread and to its subagents.
 */
export function writeScope(run: { botId?: string; unattended?: boolean }): WriteScope {
  if (run.botId !== undefined) {
    const home = botHome(run.botId);
    // An unattended run of a bot: its home and .trash/ only, with memory/, skills/ and every ALFRED.md (its own too) read-only.
    if (run.unattended) return { allow: [home, TRASH_DIR], readOnly: { dirs: ["memory", SKILLS_DIR], names: [RULES_FILE] }, outputBase: home };
    return { allow: [home, "memory", TRASH_DIR], readOnly: { dirs: [SKILLS_DIR], names: [RULES_FILE] }, except: [home], outputBase: home };
  }
  const protectedPaths = run.unattended ? PROTECTED_PATHS : { dirs: [], names: [] };
  return { readOnly: { dirs: [...protectedPaths.dirs, BOTS_DIR], names: protectedPaths.names } };
}

/** Returns a denial reason when a subagent's tool call would change long-term memory, a skill or a workspace rules file. */
export function checkSubagentWrite(root: string, toolName: string, input: Record<string, unknown>): string | undefined {
  const p = readOnlyWrite(root, toolName, input, PROTECTED_PATHS);
  if (p === undefined) return undefined;
  return `Subagents may not change ${p}: only Alfred changes memory/, ${SKILLS_DIR}/ and ${RULES_FILE} files. Report what should change in your final message instead.`;
}

function deny(reason: string) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } };
}

/**
 * Returns a denial reason when a subagent calls deliver, end_quietly, reply_annotation, spend_query, a task tool, a friction tool, bot_ask, a bot tool or a watcher tool: only Alfred talks to the user,
 * only Alfred answers the owner's annotations, only a main agent that has the tool answers questions about spend, and only Alfred manages the owner's tasks, with the owner's tap. A role's
 * tool list already leaves them out, but built-in agent types and forked skills get every tool the main thread has.
 */
export function checkSubagentTool(toolName: string): string | undefined {
  if (toolName === DELIVER_TOOL) return "Subagents may not send files: only Alfred talks to the user. Name the file in your final message instead.";
  if (toolName === REPLY_TOOL) return "Subagents may not answer annotations: only Alfred talks to the user. Say in your final message what you changed for each one instead.";
  if (TASK_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not manage the owner's tasks: only Alfred does, and only when the owner asks. Do not try again; leave it out of your work.";
  }
  if (FRICTION_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not use the friction ledger: only the main agent of the chat does, and only when the owner asks. Do not try again; leave it out of your work.";
  }
  if (BOT_ASK_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not ask other assistants: only a main agent that has bot_ask does, and the answer would not reach the owner through you. Do not try again; leave it out of your work, and say in your final message what you would have asked.";
  }
  if (BOT_PROPOSAL_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not propose bots: only a main agent the owner gave the bot tools proposes bots, with the owner's tap, and only when the owner asks. Do not try again; leave it out of your work.";
  }
  if (WATCHER_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not propose watchers: only a main agent the owner gave the watcher tools proposes them, with the owner's tap, and only when the owner asks. Do not try again; leave it out of your work.";
  }
  if (COMPUTER_ACCESS_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not propose computer access: only Alfred's own main agent does, with the owner's tap, and only when the owner asks. Do not try again; leave it out of your work.";
  }
  if (COMPUTER_EXEC_TOOL_NAMES.includes(toolName)) {
    return "Subagents may not use the owner's computers: only a main agent the owner granted a computer does. Do not try again; report in your final message what you would have run instead.";
  }
  if (QUIET_TOOL_NAMES.includes(toolName)) return "Subagents may not end the run quietly: only Alfred decides what reaches the owner. Do not try again; report what you found in your final message instead.";
  if (SPEND_TOOL_NAMES.includes(toolName)) return "Subagents may not query Alfred's spend: only a main agent that has the tool does. Do not try again; leave it out of your work.";
  return undefined;
}

/** PreToolUse hook: admits or queues Agent calls from any thread, and denies subagents deliver, the task tools and writes to memory, skills and rules. */
export function subagentGuard(root: string, admission?: AgentAdmission): HookCallbackMatcher {
  return {
    hooks: [
      async (input) => {
        if (input.hook_event_name !== "PreToolUse") return {};
        const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
        if (input.agent_id) {
          const reason = checkSubagentTool(input.tool_name) ?? checkSubagentWrite(root, input.tool_name, toolInput);
          if (reason) {
            log.warn(`denied ${input.tool_name} in subagent ${input.agent_type ?? input.agent_id}: ${reason}`);
            return deny(reason);
          }
        }
        if (input.tool_name !== AGENT_TOOL) return {};
        const call = checkAgentCall(toolInput);
        const refused = admission?.admit({
          toolUseId: input.tool_use_id,
          role: typeof call.subagent_type === "string" && call.subagent_type ? call.subagent_type : DEFAULT_AGENT_TYPE,
          model: typeof call.model === "string" && call.model ? call.model : undefined,
          description: String(call.description ?? ""),
          prompt: String(call.prompt ?? ""),
          background: call.run_in_background === true,
        });
        if (refused) {
          log.info(`Agent call not started: ${refused}`);
          return deny(refused);
        }
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: call } };
      },
    ],
  };
}

/** PostToolUseFailure hook: an admitted Agent call that failed frees what admit() reserved. */
export function agentFailureHook(admission: AgentAdmission): HookCallbackMatcher {
  return {
    hooks: [
      async (input) => {
        if (input.hook_event_name === "PostToolUseFailure" && input.tool_name === AGENT_TOOL) {
          admission.failedToStart(input.tool_use_id, input.error);
        }
        return {};
      },
    ],
  };
}

/** SubagentStart hook: every subagent, whatever its type or however it started, gets the shared subagent rules. */
export function subagentRulesHook(): HookCallbackMatcher {
  return {
    hooks: [
      async (input) => {
        if (input.hook_event_name !== "SubagentStart") return {};
        return { hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: SUBAGENT_RULES } };
      },
    ],
  };
}

export interface LiveSubagent {
  role: string;
  description: string;
  startedAt: number;
  /** The tool call that started it: an Agent call, or the Skill call of a forked skill. */
  toolUseId?: string;
}

/**
 * Follows the SDK's task messages to know which foreground subagents run,
 * forked skills included. Background ones are BackgroundRuns' business.
 */
export class SubagentTracker {
  private readonly live = new Map<string, LiveSubagent>();

  observe(m: SDKMessage, now = Date.now()): void {
    if (m.type === "result") {
      // Foreground subagents never outlive the turn; a turn cut short (spend cap, max turns) may leave no notification.
      this.live.clear();
    } else if (m.type === "system" && m.subtype === "task_started") {
      if (m.is_backgrounded || (m.task_type !== undefined && m.task_type !== "local_agent")) return;
      this.live.set(m.task_id, { role: m.subagent_type ?? DEFAULT_AGENT_TYPE, description: m.description, startedAt: now, toolUseId: m.tool_use_id });
    } else if (m.type === "system" && m.subtype === "task_updated") {
      if (m.patch.is_backgrounded) this.live.delete(m.task_id);
    } else if (m.type === "system" && m.subtype === "task_notification") {
      this.live.delete(m.task_id);
    }
  }

  get running(): LiveSubagent[] {
    return [...this.live.values()];
  }

  /** Type of the foreground subagent started by the tool call `toolUseId`, while it runs. */
  roleOf(toolUseId: string): string | undefined {
    for (const s of this.live.values()) if (s.toolUseId === toolUseId) return s.role;
    return undefined;
  }
}
