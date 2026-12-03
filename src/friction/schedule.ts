// The daily reading for friction, on the shared daily clock (src/daily.ts) that the ideas use too: once the local time
// reaches ALFRED_FRICTION_AT on a day that has not had its reading, one is started. Unset or empty, it is off. The day is
// recorded in $STATE_DIR/friction-schedule.json once the reading has started or had nothing new to read, so a restart
// does not run it twice. A refusal (the cap is reached, a reading runs, Alfred is closing) leaves the day open: the next
// check tries again.

import path from "node:path";

import { parseFrictionAt } from "../agent/config.ts";
import { startDaily } from "../daily.ts";
import { STATE_DIR } from "../store.ts";
import type { FrictionReply } from "./generate.ts";

export const FRICTION_SCHEDULE_FILE = path.join(STATE_DIR, "friction-schedule.json");

export interface DailyFrictionOptions {
  /** The time of day, HH:MM in the owner's zone, read at each check; undefined, null or empty turns the reading off. */
  at: () => string | null | undefined;
  /** Starts a reading: the handler's readFriction. */
  read: () => FrictionReply;
  /** The file that records the last day done; friction-schedule.json in the state directory by default. */
  file?: string;
  now?: () => Date;
  /** How often it checks; a minute by default. */
  checkMs?: number;
}

/** Starts the daily reading and returns a function that stops it. */
export function startDailyFriction({ at, read, file = FRICTION_SCHEDULE_FILE, now, checkMs }: DailyFrictionOptions): () => void {
  return startDaily({ name: "friction", at, parse: parseFrictionAt, start: read, file, now, checkMs });
}
