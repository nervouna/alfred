// Long-term memory: one fact per Markdown file under workspace/memory/, with a
// generated index (MEMORY.md) that is injected into every task's system prompt.
// The agent reads individual memory files on demand.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { readJson } from "../store.ts";
import { resolveInside } from "./guard.ts";
import { compareMemories, indexLine, parseMemory, type Memory } from "./memory-format.ts";

export {
  INDEX_MAX_BYTES, INDEX_MAX_LINES, MEMORY_FILE_RE, capIndex, formatMemory, indexLine, parseMemory,
  type Memory, type PromptIndex,
} from "./memory-format.ts";
export { looksLikeSecret } from "./secret.ts";

export const MEMORY_DIR = "memory";
export const MEMORY_INDEX = "MEMORY.md";
export const MEMORY_TYPES = ["user", "preference", "project", "correction"] as const;

const INDEX_HEADER = `# Memory index

<!-- Generated from the memory files in this folder after every task. Edit those files, not this one. -->
`;

/** The memory directory, or undefined when it is missing or a symlink out of the workspace. */
export function memoryDir(workspace: string): string | undefined {
  try {
    const dir = resolveInside(workspace, MEMORY_DIR);
    return dir && fs.statSync(dir).isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** The version of a memory file: the sha256 of its bytes. */
export function sha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** A memory with the bytes of its file, so that a hash of them is the hash of what the memory was parsed from. */
export interface MemoryFile {
  memory: Memory;
  bytes: Buffer;
}

/**
 * All memories with their files' bytes, most recently updated first. Only regular top-level `.md`
 * files count; symlinks are skipped so a link cannot pull outside content
 * into the system prompt.
 */
export function loadMemoryFiles(workspace: string): MemoryFile[] {
  const dir = memoryDir(workspace);
  if (!dir) return [];
  const files: MemoryFile[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === MEMORY_INDEX) continue;
    const bytes = fs.readFileSync(path.join(dir, entry.name));
    files.push({ memory: parseMemory(entry.name, bytes.toString("utf-8")), bytes });
  }
  return files.sort((a, b) => compareMemories(a.memory, b.memory));
}

/** All memories, most recently updated first (see loadMemoryFiles). */
export function loadMemories(workspace: string): Memory[] {
  return loadMemoryFiles(workspace).map((file) => file.memory);
}

/** Regenerate memory/MEMORY.md from the memory files and return its index lines. */
export function syncMemoryIndex(workspace: string): string[] {
  const dir = memoryDir(workspace);
  if (!dir) return [];
  const lines = loadMemories(workspace).map(indexLine);
  const content = `${INDEX_HEADER}\n${lines.length ? lines.join("\n") : "(no memories yet)"}\n`;
  const file = path.join(dir, MEMORY_INDEX);
  let current: string | undefined;
  try {
    current = fs.readFileSync(file, "utf-8");
  } catch {}
  if (current !== content) writeFileAtomic(file, content);
  return lines;
}

/** Write via a temp file and rename, so readers never see a partial file. A failure leaves no temp file behind. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** What running a job under the memory lock came to: its value, or that the lock was not free within the wait. */
export type Locked<T> = { locked: true; value: T } | { locked: false };

type LockHolder = "task" | "scan";
interface LockInfo {
  pid: number;
  holder: LockHolder;
  since: string;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Lock files that a MemoryLock in this process holds. */
const heldHere = new Set<string>();

/**
 * Whether the lock described by `info` is still held. One that names this
 * process's pid but is not held here was left by an earlier process with the
 * same pid: a restarted container gives its new process the pid of the one
 * that was killed.
 */
function isHeld(file: string, info: LockInfo): boolean {
  return info.pid === process.pid ? heldHere.has(file) : isAlive(info.pid);
}

/**
 * A lock file with two kinds of holder. Tasks share it with each other and a scan holds it alone. It is a file because a
 * manual scan (`cli.ts memory-scan`) runs in a separate process from the bot. A lock whose holder is gone is taken over.
 * Two locks use it: `memory.lock` is taken by the owner's edits as a task and by a scan's write step as a scan, so an
 * edit and that step never overlap; `memory-scan.lock` is taken as a scan for a whole scan, so two scans never overlap.
 */
export class MemoryLock {
  private readonly file: string;
  private holder?: LockHolder;
  private count = 0;

  constructor(file: string) {
    this.file = path.resolve(file);
  }

  tryAcquire(holder: LockHolder): boolean {
    if (this.holder) {
      if (this.holder !== "task" || holder !== "task") return false;
      this.count++;
      return true;
    }
    const info: LockInfo = { pid: process.pid, holder, since: new Date().toISOString() };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.file, JSON.stringify(info), { flag: "wx", mode: 0o600 });
        this.holder = holder;
        this.count = 1;
        heldHere.add(this.file);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const current = this.current();
      if (current ? isHeld(this.file, current) : this.justCreated()) return false;
      fs.rmSync(this.file, { force: true });
    }
    return false;
  }

  /** Poll until the lock is free; false when `timeoutMs` passes or `signal` aborts first. */
  async acquire(holder: LockHolder, timeoutMs: number, signal?: AbortSignal, pollMs = 500): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!this.tryAcquire(holder)) {
      if (signal?.aborted || Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, pollMs);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    return true;
  }

  release(): void {
    if (!this.holder || --this.count > 0) return;
    this.holder = undefined;
    heldHere.delete(this.file);
    fs.rmSync(this.file, { force: true });
  }

  /** An unreadable lock file may still be being written by its new holder. */
  private justCreated(): boolean {
    try {
      return Date.now() - fs.statSync(this.file).mtimeMs < 5_000;
    } catch {
      return false;
    }
  }

  /** Who holds the lock, for messages; undefined when it is free or unreadable. */
  current(): LockInfo | undefined {
    try {
      return readJson<LockInfo>(this.file);
    } catch {
      return undefined;
    }
  }
}
