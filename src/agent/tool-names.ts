export const TASK_TOOL_NAMES = ["mcp__alfred__task_list", "mcp__alfred__task_create", "mcp__alfred__task_update"];

export const FRICTION_TOOL_NAMES = ["mcp__alfred__friction_review", "mcp__alfred__friction_add", "mcp__alfred__friction_delete"];

export const BOT_ASK_TOOL_NAMES = ["mcp__alfred__bot_ask"];

export const BOT_PROPOSAL_TOOL_NAMES = ["mcp__alfred__bot_list", "mcp__alfred__bot_propose"];

export const COMPUTER_ACCESS_TOOL_NAMES = ["mcp__alfred__computer_access_list", "mcp__alfred__computer_access_propose"];

export const COMPUTER_EXEC_TOOL_NAMES = [
  "mcp__alfred__computer_list",
  "mcp__alfred__computer_exec",
  "mcp__alfred__computer_read",
  "mcp__alfred__computer_write",
  "mcp__alfred__computer_start",
  "mcp__alfred__computer_status",
  "mcp__alfred__computer_cancel",
  "mcp__alfred__computer_browse",
];

/** The tool only a chat run has: read-only, and denied to subagents (subagents.ts). */
export const SPEND_TOOL_NAMES = ["mcp__alfred__spend_query"];
/** The tool only the main agent of a task run has (subagents.ts denies it to subagents). */
export const QUIET_TOOL_NAMES = ["mcp__alfred__end_quietly"];
