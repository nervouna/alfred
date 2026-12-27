/** Cap on the index injected into the system prompt. */
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 8 * 1024;
const DESCRIPTION_MAX_CHARS = 200;

/** Memory file names: kebab-case ASCII, so they are easy to type and never collide with MEMORY.md. */
export const MEMORY_FILE_RE = /^[a-z0-9][a-z0-9-]{0,79}\.md$/;

export const MEMORY_TYPES = ["user", "preference", "project", "correction"] as const;

export interface Memory {
  /** File name inside memory/. */
  file: string;
  name: string;
  description: string;
  type: string;
  /** YYYY-MM-DD; empty when the file has none. */
  updated: string;
  body: string;
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return String(JSON.parse(v));
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** Parse a memory file: `key: value` frontmatter between `---` lines, then the body. Tolerates missing frontmatter. */
export function parseMemory(file: string, text: string): Memory {
  const fields: Record<string, string> = {};
  let body = text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match) {
    for (const line of (match[1] ?? "").split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon > 0) fields[line.slice(0, colon).trim().toLowerCase()] = unquote(line.slice(colon + 1));
    }
    body = text.slice(match[0].length);
  }
  return {
    file,
    name: fields.name || file.replace(/\.md$/, ""),
    description: fields.description ?? "",
    type: fields.type ?? "",
    updated: fields.updated ?? "",
    body: body.trim(),
  };
}

export function formatMemory(m: Omit<Memory, "file">): string {
  const field = (s: string) => JSON.stringify(oneLine(s, 500));
  return `---\nname: ${field(m.name)}\ndescription: ${field(m.description)}\ntype: ${m.type}\nupdated: ${m.updated}\n---\n\n${m.body.trim()}\n`;
}

export function compareMemories(a: Memory, b: Memory, locale?: string): number {
  return b.updated.localeCompare(a.updated, locale) || a.name.localeCompare(b.name, locale);
}

export function indexLine(m: Memory): string {
  const description = oneLine(m.description || m.body, DESCRIPTION_MAX_CHARS);
  const line = `- [${oneLine(m.name, 80)}](${m.file})${description ? ` — ${description}` : ""}`;
  // The prompt wraps the index in <memory-index> tags; a memory must not close them.
  return line.replace(/<(\/?memory-index)/gi, "‹$1");
}

export interface PromptIndex {
  /** Lines that fit under the cap. */
  lines: string[];
  /** Number of memories in the full index. */
  total: number;
}

/** Keep the leading index lines that fit within both caps. */
export function capIndex(lines: string[], maxLines = INDEX_MAX_LINES, maxBytes = INDEX_MAX_BYTES): PromptIndex {
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, "utf-8") + 1;
    if (kept.length >= maxLines || bytes + size > maxBytes) break;
    kept.push(line);
    bytes += size;
  }
  return { lines: kept, total: lines.length };
}
