// What a bot's chat run is offered: always the file tools, Skill, the question tool and deliver, move_file and render_pdf;
// beyond them only what the bot's `tools` name, and still only what the owner's external tool policy offers.

import type { Bot } from "../api/schema.ts";
import { FILE_TOOLS } from "./config.ts";
import type { ExternalServer } from "./external.ts";
import { OWN_SERVER } from "./external.ts";

const WEB_TOOLS = ["WebSearch", "WebFetch"];
const IMAGE_TOOL = `mcp__${OWN_SERVER}__generate_image`;
const BOT_LIST_TOOL = `mcp__${OWN_SERVER}__bot_list`;
const BOT_PROPOSE_TOOL = `mcp__${OWN_SERVER}__bot_propose`;
const BOT_ASK_TOOL = `mcp__${OWN_SERVER}__bot_ask`;
const WATCHER_PROPOSE_TOOL = `mcp__${OWN_SERVER}__watcher_propose`;
const SPEND_TOOL = `mcp__${OWN_SERVER}__spend_query`;
/** The names a bot's `tools` may name that are Alfred's own or built in: the ones botToolOffer takes, never an external tool. */
export const BOT_BUILTIN_TOOLS: readonly string[] = [...WEB_TOOLS, "Agent", IMAGE_TOOL, BOT_LIST_TOOL, BOT_PROPOSE_TOOL, BOT_ASK_TOOL, WATCHER_PROPOSE_TOOL, SPEND_TOOL];
/** The tools Alfred's own server gives every bot's run. */
const BOT_ALFRED_TOOLS = ["mcp__alfred__deliver", "mcp__alfred__move_file", "mcp__alfred__render_pdf"];

export interface BotToolOffer {
  /** The built-in tools: file tools, Skill, and what the bot names of WebSearch, WebFetch and Agent (which brings TaskStop). */
  builtin: string[];
  /** Alfred's own tools: deliver, move_file and render_pdf, and generate_image when the bot names it. */
  alfred: string[];
  /** Whether Alfred's own generate_image is named; a configured server's image tool may still replace it. */
  generateImage: boolean;
  /** Whether the Agent tool, with TaskStop and the subagent roles, is offered. */
  agent: boolean;
  /** The bot-making tools the bot names: naming bot_propose brings bot_list with it, naming only bot_list gives the list alone; naming bot_ask also gives the list alone, never bot_propose. Offered by agentOptions on Alfred's terms. */
  botProposals: "none" | "list" | "propose";
  /** Whether the bot names bot_ask: offered by agentOptions in its attended chat only, on Alfred's terms (an owner to ask and a way to ask). */
  botAsk: boolean;
  /** Whether the bot names watcher_propose, which brings watcher_list with it: offered by agentOptions on the task tools' terms. Naming watcher_list alone is ignored. */
  watchers: boolean;
  /** Whether the bot names spend_query: it has it in its chat and in its own task and revision runs, and it reads the spend of every bot. */
  spend: boolean;
  /** The configured servers, narrowed to the tools the bot names: a server it names nothing of keeps none. */
  servers: ExternalServer[];
  /** Names in `bot.tools` that are none of the above, for the log. */
  ignored: string[];
}

/** The configured server of a full tool name `mcp__<server>__<tool>`, by the longest server prefix: a server name may end in "_". */
function serverOfFullName(servers: readonly ExternalServer[], name: string): { server: ExternalServer; tool: string } | undefined {
  let found: { server: ExternalServer; tool: string } | undefined;
  for (const server of servers) {
    const prefix = `mcp__${server.name}__`;
    if (name.startsWith(prefix) && (!found || prefix.length > `mcp__${found.server.name}__`.length)) found = { server, tool: name.slice(prefix.length) };
  }
  return found;
}

/** What `bot.tools` gives a run, given the servers the owner configured (before any policy of theirs narrows a call further). */
export function botToolOffer(bot: Pick<Bot, "tools">, configured: readonly ExternalServer[]): BotToolOffer {
  const named = new Set(bot.tools);
  const ignored: string[] = [];
  const wholeServers = new Set<string>();
  const toolsOf = new Map<string, Set<string>>();
  for (const name of bot.tools) {
    if (BOT_BUILTIN_TOOLS.includes(name)) continue;
    const whole = configured.find((s) => name === `mcp__${s.name}`);
    if (whole) {
      wholeServers.add(whole.name);
      continue;
    }
    const full = serverOfFullName(configured, name);
    // A tool the server does not offer matches nothing: keep() would drop it, so it is ignored here, where a proposal is refused.
    if (full && full.server.name !== OWN_SERVER && full.server.tools.includes(full.tool)) {
      toolsOf.set(full.server.name, (toolsOf.get(full.server.name) ?? new Set()).add(full.tool));
      continue;
    }
    ignored.push(name);
  }
  const agent = named.has("Agent");
  const keep = (server: ExternalServer, tools: readonly string[]) =>
    wholeServers.has(server.name) ? [...tools] : tools.filter((tool) => toolsOf.get(server.name)?.has(tool));
  return {
    builtin: [...FILE_TOOLS, ...WEB_TOOLS.filter((t) => named.has(t)), "Skill", ...(agent ? ["Agent", "TaskStop"] : [])],
    alfred: [...BOT_ALFRED_TOOLS, ...(named.has(IMAGE_TOOL) ? [IMAGE_TOOL] : [])],
    generateImage: named.has(IMAGE_TOOL),
    agent,
    botProposals: named.has(BOT_PROPOSE_TOOL) ? "propose" : named.has(BOT_LIST_TOOL) || named.has(BOT_ASK_TOOL) ? "list" : "none",
    botAsk: named.has(BOT_ASK_TOOL),
    watchers: named.has(WATCHER_PROPOSE_TOOL),
    spend: named.has(SPEND_TOOL),
    servers: configured
      .filter((server) => server.name !== OWN_SERVER)
      .map((server) => {
        const tools = keep(server, server.tools);
        // A tool the bot is not given keeps no card either.
        const confirm = Object.fromEntries(Object.entries(server.confirm ?? {}).filter(([tool]) => tools.includes(tool)));
        return { ...server, tools, unattended: keep(server, server.unattended), subagents: keep(server, server.subagents), confirm };
      }),
    ignored,
  };
}
