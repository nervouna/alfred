// The handler the local scripts run: the real agent handler on the app channel, as `run` builds it.
// A reply to the owner is a message.created event, which is its delivery; the scripts follow the event
// log, and talk to the handler through the command API (src/api/server.ts), which each script starts
// itself. handler-smoke.ts and app-dev.ts both build their handler here; a script that serves the task
// commands makes the task store itself, as `run` does, and passes it in.

import type { query } from "@anthropic-ai/claude-agent-sdk";

import { createAgentHandler } from "../src/agent/handler.ts";
import type { AgentHandler } from "../src/agent/handler.ts";
import type { BotStore } from "../src/bots/store.ts";
import { appOutbound } from "../src/channels.ts";
import type { Documents } from "../src/documents/register.ts";
import type { FrictionStore } from "../src/friction/store.ts";
import type { IdeaStore } from "../src/ideas/store.ts";
import type { SettingsStore } from "../src/settings/store.ts";
import type { TaskStore } from "../src/tasks/store.ts";
import type { WatcherStore } from "../src/watchers/store.ts";

/** The agent handler for the owner, with the app as its only channel. With a task store it runs the tasks when they fall due, polling every `taskPollMs` (30 s by default). `runQuery` replaces the SDK's query (the compact scenario watches its messages). `documents` is what startDocuments (src/documents/startup.ts) opens: with it, files delivered become documents and runs commit their files, as in `run`. With `ideas` (the one idea store) the handler generates ideas. With `friction` (the one friction ledger) it reads the day for friction. With `settings` (the one settings store) it follows the owner's settings. With `bots` (the one bot store) a message sent to a bot starts a run of that bot. With `watchers` (the one watcher store) an attended chat run can propose a watcher. With `computerAccess` (the one grant store and the one job hub, as `run` builds them) the owner's chat gets the computer access tools and a run whose bot has a grant gets the computer tools. */
export function createLocalHandler(
  options: { tasks?: TaskStore; taskPollMs?: number; runQuery?: typeof query; documents?: Documents; ideas?: IdeaStore; friction?: FrictionStore; settings?: SettingsStore; bots?: BotStore; watchers?: WatcherStore; computerAccess?: NonNullable<Parameters<typeof createAgentHandler>[0]["computerAccess"]> } = {},
): AgentHandler {
  return createAgentHandler({ out: appOutbound(), ...options });
}
