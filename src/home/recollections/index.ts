import { createHash } from "node:crypto";
import { z } from "zod";

import { MEMORY_FILE_RE, capIndex, compareMemories, indexLine, parseMemory, type Memory } from "../../agent/memory-format.ts";
import { looksLikeSecret } from "../../agent/secret.ts";
import { BotIdSchema, DEFAULT_BOT_ID } from "../../api/schema.ts";

const maxFiles = 1024;
const maxFileBytes = 64 * 1024;
const maxTotalBytes = 4 * 1024 * 1024;
const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

export function portable(text: string) {
  return text.isWellFormed() && !text.includes("\0") && !looksLikeSecret(text) && !/\bBearer\s+\S+/i.test(text);
}

export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/).refine(portable);
const origin = { workspaceId: id, snapshotId: id };
const reference = {
  sourceId: id,
  role: z.enum(["memory", "root-rules", "bot-rules", "skill"]),
  botId: BotIdSchema.nullable(),
  path: z.string().max(128).refine(portable),
};
const Source = z.strictObject({ ...origin, ...reference, bytes: z.instanceof(Uint8Array) });
const Entry = z.strictObject({
  ...reference,
  length: z.int().nonnegative().max(maxFileBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const Manifest = z.strictObject({
  version: z.literal(1),
  ...origin,
  locale: z.string().min(1).max(64),
  files: z.array(Entry).min(1).max(maxFiles),
});

export type RecollectionSource = z.infer<typeof Source>;
export type RecollectionManifest = z.infer<typeof Manifest>;

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error();
}

export function isMemoryFile(file: string) {
  return MEMORY_FILE_RE.test(file) && file !== "memory.md" && file !== "alfred.md";
}

function checkPath({ role, botId, path }: RecollectionSource) {
  if (role === "bot-rules") {
    check(botId && botId !== DEFAULT_BOT_ID && path === `bots/${botId}/ALFRED.md`);
    return;
  }
  check(botId === null);
  switch (role) {
    case "memory":
      check(path.startsWith("memory/") && isMemoryFile(path.slice("memory/".length)));
      break;
    case "root-rules":
      check(path === "ALFRED.md");
      break;
    case "skill":
      check(/^skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/.test(path));
      break;
  }
}

function selectedFiles(input: unknown, manifest: RecollectionManifest) {
  check(Array.isArray(input) && input.length === manifest.files.length);
  const selected = new Map<string, RecollectionSource>();
  const paths = new Set<string>();
  let total = 0;
  let hasHome = false;
  for (const raw of input) {
    const file = Source.parse(raw);
    check(file.workspaceId === manifest.workspaceId && file.snapshotId === manifest.snapshotId);
    check(!selected.has(file.sourceId) && !paths.has(file.path));
    checkPath(file);
    if (file.role === "bot-rules") {
      check(!hasHome);
      hasHome = true;
    }
    check(!(file.bytes.buffer instanceof SharedArrayBuffer) && file.bytes.byteLength <= maxFileBytes);
    total += file.bytes.byteLength;
    check(total <= maxTotalBytes);
    selected.set(file.sourceId, { ...file, bytes: new Uint8Array(file.bytes) });
    paths.add(file.path);
  }
  check(selected.size === manifest.files.length);
  return manifest.files.map(expected => {
    const file = selected.get(expected.sourceId);
    check(file);
    selected.delete(expected.sourceId);
    check(file.path === expected.path && file.role === expected.role && file.botId === expected.botId);
    check(file.bytes.byteLength === expected.length);
    check(createHash("sha256").update(file.bytes).digest("hex") === expected.sha256);
    return file;
  });
}

export function readRecollections(input: unknown, trustedManifest: unknown) {
  try {
    const manifest = Manifest.parse(trustedManifest);
    const { locale } = manifest;
    check(new Intl.Collator(locale).resolvedOptions().locale === locale);
    const files = selectedFiles(input, manifest);
    const memories: { sourceId: string; memory: Memory }[] = [];
    for (const { sourceId, role, path, bytes } of files) {
      const text = decoder.decode(bytes);
      check(portable(text));
      if (role !== "memory") continue;
      const memory = parseMemory(path.slice("memory/".length), text);
      check(Object.values(memory).every(portable));
      memories.push({ sourceId, memory });
    }
    memories.sort(({ memory: a }, { memory: b }) => {
      const order = compareMemories(a, b, locale);
      if (order || a.file === b.file) return order;
      return a.file < b.file ? -1 : 1;
    });
    const lines = memories.map(item => indexLine(item.memory));
    return { manifest, files, memories, lines, capped: capIndex(lines) };
  } catch {
    throw new Error("Invalid recollection snapshot");
  }
}
