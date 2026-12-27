import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

export function requirePrint(condition: unknown): asserts condition {
  if (!condition) throw new Error("Print unavailable");
}

export function digest(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function identity(stat: fs.BigIntStats) {
  requirePrint(process.geteuid && stat.uid === BigInt(process.geteuid()));
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.birthtimeNs].join(":");
}

export function directory(path: string) {
  requirePrint(isAbsolute(path) && fs.realpathSync.native(path) === path);
  const stat = fs.lstatSync(path, { bigint: true });
  requirePrint(stat.isDirectory() && (stat.mode & 0o7777n) === 0o700n);
  return identity(stat);
}

export function absent(path: string) {
  return !fs.lstatSync(path, { throwIfNoEntry: false });
}

function stamp(stat: fs.BigIntStats, limit: number, privateFile: boolean) {
  requirePrint(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= limit);
  const mode = stat.mode & 0o7777n;
  if (privateFile) requirePrint(mode === 0o400n || mode === 0o600n);
  return [identity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

interface ReadOptions {
  rendered?: boolean;
  expected?: { identity: string; bytes: number; sha256: string };
}

export function readOrdinary(file: string, limit: number, { expected, rendered }: ReadOptions = {}) {
  const current = () => {
    requirePrint(fs.realpathSync.native(file) === file);
    return stamp(fs.lstatSync(file, { bigint: true }), limit, !rendered);
  };
  const original = current();
  const identity = digest(original);
  if (expected) requirePrint(expected.identity === identity);
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    requirePrint(stamp(opened, limit, !rendered) === original && current() === original);
    if (expected) requirePrint(expected.bytes === Number(opened.size));
    const data = Buffer.alloc(Number(opened.size));
    requirePrint(fs.readSync(fd, data, 0, data.length, 0) === data.length);
    requirePrint(stamp(fs.fstatSync(fd, { bigint: true }), limit, !rendered) === original && current() === original);
    const sha256 = digest(data);
    if (expected) requirePrint(expected.sha256 === sha256);
    return { data, identity, sha256, bytes: data.length };
  } finally {
    fs.closeSync(fd);
  }
}

export function exclusive(file: string, data: string | Buffer) {
  fs.writeFileSync(file, data, { mode: 0o600, flag: "wx", flush: true });
}

export function publish(source: string, target: string, recheck: () => void) {
  const parent = dirname(target);
  const { O_DIRECTORY, O_RDONLY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(parent, O_DIRECTORY | O_RDONLY | O_NOFOLLOW);
  try {
    const pinned = identity(fs.fstatSync(fd, { bigint: true }));
    recheck();
    requirePrint(directory(parent) === pinned);
    const relative = process.platform === "linux" ? join("/proc/self/fd", String(fd), basename(target)) : target;
    fs.linkSync(source, relative);
  } finally {
    fs.closeSync(fd);
  }
}
