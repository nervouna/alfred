// The tools of Alfred's attended chat that are loaded on demand, behind ToolSearch, and not put into every prompt (docs/agent.md).

import { BOT_PROPOSAL_TOOL_NAMES } from "./bot-proposal-tools.ts";
import { COMPUTER_ACCESS_TOOL_NAMES } from "./computer-access-tools.ts";
import { FRICTION_TOOL_NAMES } from "./friction-tools.ts";
import { TASK_TOOL_NAMES } from "./task-tools.ts";
import { SPEND_TOOL_NAMES } from "./tools.ts";
import { WATCHER_TOOL_NAMES } from "./watcher-tools.ts";

/**
 * The tools a run defers when it defers any: the owner's tasks, bots, watchers, computer access, the friction ledger and
 * the spend report, which few runs call. Every other tool of Alfred's server stays loaded (createAlfredTools stamps them by
 * complement, so a tool added later is loaded until it is named here). A tool in this list that a run was not offered is
 * not registered in that run, so ToolSearch finds nothing of it.
 */
export const DEFERRED_TOOL_NAMES: readonly string[] = [...TASK_TOOL_NAMES, ...BOT_PROPOSAL_TOOL_NAMES, ...WATCHER_TOOL_NAMES, ...COMPUTER_ACCESS_TOOL_NAMES, ...FRICTION_TOOL_NAMES, ...SPEND_TOOL_NAMES];
