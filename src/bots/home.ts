// Where a bot lives in the workspace (#274): Alfred's home is the workspace root, every other bot's is bots/<id>/.

import fs from "node:fs";
import path from "node:path";

import { resolveInside } from "../agent/guard.ts";

/** The top-level folder of the other bots' homes. Alfred's chat reads it and never writes it. */
export const BOTS_DIR = "bots";

/** The folders a bot's home holds, as the root holds the same ones for Alfred. */
const HOME_SUBDIRS = ["inbox", "reports", "notes"];

/** A bot's home, relative to the workspace and spelled with `/`. */
export function botHome(botId: string): string {
  return `${BOTS_DIR}/${botId}`;
}

/**
 * Creates the bot's home and its folders when they are missing; returns whether the home was new. Throws, and makes
 * nothing, when the home or a folder of it resolves outside the workspace (a link followed through the file tools'
 * confinement check, guard.ts), so a run's files never land elsewhere.
 */
export function ensureBotHome(workspace: string, botId: string): boolean {
  const home = botHome(botId);
  for (const rel of [BOTS_DIR, home, ...HOME_SUBDIRS.map((dir) => `${home}/${dir}`)]) {
    if (resolveInside(workspace, rel) === undefined) throw new Error(`${rel} resolves outside the workspace, so the bot's home is not created.`);
  }
  const created = !fs.existsSync(path.join(workspace, home));
  for (const dir of HOME_SUBDIRS) {
    try {
      fs.mkdirSync(path.join(workspace, home, dir), { recursive: true });
    } catch (err) {
      throw new Error(`${home}/${dir} cannot be made.`, { cause: err });
    }
  }
  return created;
}
