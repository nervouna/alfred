import fs from "node:fs";
import path from "node:path";

/** Claude Code keys a project's transcripts by its working directory with every non-alphanumeric character replaced. */
export function transcriptDirs(configDir: string, workspace: string): string[] {
  const cwds = new Set([path.resolve(workspace)]);
  try {
    cwds.add(fs.realpathSync(workspace));
  } catch {}
  return [...cwds]
    .map((cwd) => path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")))
    .filter((dir) => fs.existsSync(dir));
}
