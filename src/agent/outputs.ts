// Where generate_image and save_media put a file when the call names no output. The folder names live here once: the
// tools write there (image.ts, media.ts), the guard checks there (guard.ts) and the tool descriptions name it (tools.ts).

export const OUTPUT_DIRS = { image: "images", video: "video", audio: "audio" } as const;
export type OutputKind = keyof typeof OUTPUT_DIRS;

/** The workspace-relative folder a kind's default outputs go to: under `base` (a bot's home) when the run has one, else at the workspace root. */
export function defaultOutputDir(kind: OutputKind, base?: string): string {
  return base ? `${base}/${OUTPUT_DIRS[kind]}` : OUTPUT_DIRS[kind];
}
