// The daily generation of ideas, on the shared daily clock (src/daily.ts): once the local time reaches the ideasAt setting
// on a day that has not had its scheduled generation, one is started. The setting is read at each check, so the owner
// can move the time or turn the generation off while Alfred runs. The day is recorded in $STATE_DIR/ideas-schedule.json
// once a generation has started or the day was skipped for lateness or for the ideas already open, so a restart does not
// run it twice. A refusal (the cap is reached, a generation runs, Alfred is closing) leaves the day open: the next check
// tries again.

import path from "node:path";

import { parseIdeasAt } from "../agent/config.ts";
import type { IdeaGenerationAccepted, IdeaTrigger } from "../api/schema.ts";
import type { IdeaReply } from "../api/server.ts";
import { startDaily } from "../daily.ts";
import { STATE_DIR } from "../store.ts";
import type { IdeaStore } from "./store.ts";

export const IDEAS_SCHEDULE_FILE = path.join(STATE_DIR, "ideas-schedule.json");
/** With this many ideas open, the day's generation is skipped. */
export const OPEN_IDEAS_SKIP = 5;

export interface DailyIdeasOptions {
  /**
   * The time of day, HH:MM in the process's time zone, which is the owner's, read at each check. Undefined, null or an
   * empty string turns the daily generation off: nothing is started until a time comes back.
   */
  at: () => string | null | undefined;
  ideas: Pick<IdeaStore, "list">;
  /** Starts a generation, told what started it (always the daily schedule): the handler's generateIdeas. */
  generate: (trigger: IdeaTrigger) => IdeaReply<IdeaGenerationAccepted>;
  /** The file that records the last day done; ideas-schedule.json in the state directory by default. */
  file?: string;
  now?: () => Date;
  /** How often it checks; a minute by default. */
  checkMs?: number;
}

/**
 * Starts the daily generation and returns a function that stops it. It checks at once and then every `checkMs`. The
 * timer does not keep the process alive. A failure of a check is logged and the timer goes on: so is a time that is not
 * HH:MM, which starts nothing. With no time the generation is off, and nothing is started.
 */
export function startDailyIdeas({ at, ideas, generate, file = IDEAS_SCHEDULE_FILE, now, checkMs }: DailyIdeasOptions): () => void {
  return startDaily({
    name: "ideas",
    at,
    parse: parseIdeasAt,
    start: () => generate("daily"),
    skip: () => {
      const open = ideas.list().filter((idea) => idea.state === "open").length;
      return open >= OPEN_IDEAS_SKIP ? `${open} open ideas` : undefined;
    },
    file,
    now,
    checkMs,
  });
}
