import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { unsafeCharacter } from "../../agent/external-confirm.ts";
import { checkToolInput } from "../../agent/guard.ts";
import { looksLikeSecret } from "../../agent/secret.ts";
import { writeScope } from "../../agent/subagents.ts";
import { DocumentReviseSchema } from "../../api/schema.ts";
import { VERSIONS_GIT_DIR } from "../../documents/versions.ts";
import { STATE_DIR, WORKSPACE_DIR } from "../../store.ts";
import { Id, plain } from "../operations/policy.ts";

const limit = 4096;
const fragment = z.string().min(1).max(256).refine(value => value.trim() !== "");
const grant = z.strictObject({
  id: Id, owner: z.literal("owner"), actor: z.literal("main"), botId: z.literal("alfred"),
  deviceId: Id, role: z.literal("app"), approved: z.literal(true), scope: z.literal("synthetic-revision"),
  expiresAt: z.int().positive(), workspace: z.literal(WORKSPACE_DIR),
  path: z.string().regex(/^notes\/[a-z0-9][a-z0-9-]{0,63}\.(md|txt)$/),
  command: DocumentReviseSchema, oldText: fragment, newText: fragment, reply: fragment,
});

export type Correction = z.infer<typeof grant>;

export function requireRevision(allowed: unknown): asserts allowed {
  if (!allowed) throw new Error("Revision unavailable");
}

export function approval(input: Correction) {
  requireRevision(plain(input) && plain(input.command));
  const copy = grant.safeParse(input).data;
  requireRevision(copy && isDeepStrictEqual(input, copy) && copy.command.annotations.length === 1);
  requireRevision(copy.oldText !== copy.newText && copy.reply === copy.reply.trim());
  return copy;
}

function folder(path: string) {
  const stat = fs.lstatSync(path, { bigint: true });
  requireRevision(stat.isDirectory() && !(stat.mode & 0o077n) && fs.realpathSync.native(path) === path);
  return [stat.dev, stat.ino].join(":");
}

export function stateRoot(directory: string) {
  requireRevision(dirname(directory) === fs.realpathSync.native(tmpdir()));
  requireRevision(WORKSPACE_DIR === join(directory, "workspace") && STATE_DIR === join(directory, "state"));
  return [directory, STATE_DIR, dirname(VERSIONS_GIT_DIR)].map(folder).join("/");
}

export function scratch() {
  return [WORKSPACE_DIR, join(WORKSPACE_DIR, "notes"), VERSIONS_GIT_DIR].map(folder).join("/");
}

function stamp(stat: fs.BigIntStats) {
  requireRevision(stat.isFile() && stat.nlink === 1n && !(stat.mode & 0o177n) && stat.size > 0n && stat.size <= limit);
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

export function readNote(path: string) {
  const file = join(WORKSPACE_DIR, path);
  requireRevision(!checkToolInput(WORKSPACE_DIR, "Edit", { file_path: file }, writeScope({ unattended: true })));
  const identity = stamp(fs.lstatSync(file, { bigint: true }));
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    requireRevision(stamp(stat) === identity);
    const bytes = Buffer.alloc(Number(stat.size));
    requireRevision(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
    requireRevision(stamp(fs.fstatSync(fd, { bigint: true })) === identity);
    requireRevision(stamp(fs.lstatSync(file, { bigint: true })) === identity);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { identity, text };
  } finally {
    fs.closeSync(fd);
  }
}

export function correction(text: string, proposal: Correction, credential: (value: string) => boolean) {
  const { oldText, newText, command, reply } = proposal;
  const offset = text.indexOf(oldText);
  requireRevision(offset >= 0 && text.lastIndexOf(oldText) === offset && oldText !== text);
  const before = text.slice(0, offset);
  const after = text.slice(offset + oldText.length);
  const annotation = command.annotations[0]!;
  const { target } = annotation;
  const values = [text, oldText, newText, reply, annotation.comment, proposal.path, proposal.id];
  if (target.kind === "passage") {
    requireRevision(target.quote === oldText && before.endsWith(target.prefix) && after.startsWith(target.suffix));
    values.push(target.prefix, target.suffix);
  }
  const edited = before + newText + after;
  requireRevision(Buffer.byteLength(edited) <= limit);
  for (const value of [...values, edited]) {
    requireRevision(!unsafeCharacter(value.replaceAll("\r\n", "\n")) && !looksLikeSecret(value));
    requireRevision(!/\bBearer\s+\S+/i.test(value) && !credential(value));
  }
  return edited;
}

export function replaceNote(
  path: string, previous: ReturnType<typeof readNote>, text: string, verify: () => void, publishing: () => void,
) {
  verify();
  const temporary = join(STATE_DIR, randomUUID());
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    const staged = stamp(fs.fstatSync(fd, { bigint: true }));
    verify();
    requireRevision(stamp(fs.lstatSync(temporary, { bigint: true })) === staged);
    requireRevision(isDeepStrictEqual(readNote(path), previous));
    publishing();
    fs.renameSync(temporary, join(WORKSPACE_DIR, path));
  } finally {
    fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
