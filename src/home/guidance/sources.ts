import { createHash } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { looksLikeSecret } from "../../agent/secret.ts";

export interface Roots {
  bakedSkills: string;
  workspace: string;
}

export const maxEntries = 16;
const ruleBytes = 8 * 1024;
const skillBytes = 16 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const invisible = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const dynamic = /!\s*`|(?:`{3}|~{3}) *(?:!|(?:bash|sh|shell|zsh|powershell)\b)|\$[\w{[(]/i;

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid guidance");
}

function stamp(stat?: fs.BigIntStats) {
  if (!stat) return;
  return [stat.dev, stat.ino, stat.size, stat.nlink, stat.ctimeNs, stat.mtimeNs].join(":");
}

function boundedRead(file: string, stat: fs.BigIntStats, limit: number) {
  check(stat.isFile() && stat.nlink === 1n && stat.size > 0 && stat.size <= limit);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    check(stamp(fs.fstatSync(fd, { bigint: true })) === stamp(stat));
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    check(offset === Number(stat.size) && stamp(fs.fstatSync(fd, { bigint: true })) === stamp(stat));
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

export class Sources {
  readonly #roots: Roots;
  readonly #seen = new Map<string, fs.BigIntStats | undefined>();
  readonly #version = createHash("sha256");

  constructor(roots: Roots) {
    this.#roots = roots;
    const { bakedSkills, workspace } = roots;
    for (const root of [bakedSkills, workspace]) {
      check(isAbsolute(root) && root !== sep && fs.realpathSync.native(root) === root && this.#stat(root)?.isDirectory());
    }
    check(bakedSkills !== workspace && !workspace.startsWith(bakedSkills + sep) && !bakedSkills.startsWith(workspace + sep));
  }

  #stat(path: string) {
    if (!this.#seen.has(path)) {
      this.#seen.set(path, fs.lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    }
    return this.#seen.get(path);
  }

  #read(path: string, limit: number) {
    const stat = this.#stat(path);
    if (!stat) return;
    const bytes = boundedRead(path, stat, limit);
    const text = decoder.decode(bytes);
    check(!invisible.test(text.replace(/\r?\n/g, "")) && !dynamic.test(text) && text.trim());
    const version = createHash("sha256").update(bytes).update(stamp(stat)!).digest("hex");
    this.#version.update(version);
    return { text, version };
  }

  skill(name: string) {
    const match = /^(alfred|workspace):([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(name);
    check(match && match[2] && match[2].length <= 64);
    const { workspace, bakedSkills } = this.#roots;
    const base = match[1] === "alfred" ? bakedSkills : join(workspace, "skills");
    const folder = join(base, match[2]);
    check(this.#stat(base)?.isDirectory() && this.#stat(folder)?.isDirectory());
    const source = this.#read(join(folder, "SKILL.md"), skillBytes + 2048);
    check(source);
    const header = /^---\r?\nname: ([a-z0-9-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(source.text);
    check(header && header[1] === match[2] && header[2]);
    const description = header[2];
    check(description.length <= 300 && description.trim() === description && /^[\p{L}\p{N}]/u.test(description));
    check(!/:\s| #/.test(description));
    const body = source.text.slice(header[0].length);
    check(body.trim() && Buffer.byteLength(body) <= skillBytes);
    return { description, body: body.trim(), version: source.version };
  }

  rules(paths: readonly string[], bot: string) {
    const { workspace } = this.#roots;
    const dirs = new Set([workspace]);
    for (const path of paths) {
      const parts = path.split("/");
      check(parts.length <= 16);
      if (parts[0]?.toLowerCase() === "bots") check(parts[0] === "bots" && parts[1] === bot);
      let dir = workspace;
      for (const [index, part] of parts.entries()) {
        check(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(part) && !part.endsWith("."));
        dir = join(dir, part);
        const stat = this.#stat(dir);
        if (stat?.isDirectory()) dirs.add(dir);
        else check(index === parts.length - 1 && stat?.isFile() && stat.nlink === 1n);
      }
    }
    const rules = [];
    for (const dir of dirs) {
      const rule = this.#read(join(dir, "ALFRED.md"), ruleBytes);
      if (!rule) continue;
      check(rules.length + 1 < maxEntries);
      const scope = relative(workspace, dir).split(sep).join("/");
      const ref = scope ? "rules:dir:" + scope : "rules:root";
      check(ref.length <= 256 && !looksLikeSecret(ref));
      rules.push({ ref, text: rule.text.trim() });
    }
    return rules;
  }

  finish() {
    for (const [file, stat] of this.#seen) {
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      check(stamp(stat) === stamp(current));
      this.#version.update(JSON.stringify([file, String(stat?.dev), String(stat?.ino)]));
    }
    return this.#version.digest("hex");
  }
}
