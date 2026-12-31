import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { checkSnapshot, SnapshotError, SnapshotFacts } from "./snapshot-facts.ts";

function stamp(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

function canonical(directory: string) {
  checkSnapshot(path.isAbsolute(directory) && fs.realpathSync.native(directory) === directory, "root");
  return directory;
}

function capture(directory: string, home: boolean) {
  const root = canonical(directory);
  const digest = createHash("sha256").update("alfred-stopped-v1\n");
  const facts = new SnapshotFacts();
  const stamps = new Map<string, string>();
  const directories = new Set<string>();
  const scratch = Buffer.allocUnsafe(128 * 1024);
  const counts = { directories: 0, files: 0, bytes: 0, links: 0 };

  function file(name: string, fd: number, size: number) {
    const hash = createHash("sha256");
    const collect = facts.reads(name);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      const length = fs.readSync(fd, scratch);
      if (length === 0) break;
      bytes += length;
      checkSnapshot(bytes <= size, "changed");
      const data = scratch.subarray(0, length);
      hash.update(data);
      if (collect) chunks.push(Buffer.from(data));
    }
    checkSnapshot(bytes === size, "changed");
    const sha256 = hash.digest("hex");
    if (collect) facts.add(name, Buffer.concat(chunks), sha256);
    counts.files++;
    counts.bytes += bytes;
    checkSnapshot(Number.isSafeInteger(counts.bytes), "size");
    return [bytes, sha256];
  }

  function visit(name: string, location: string, top = false) {
    const stat = fs.lstatSync(location, { bigint: true });
    const expected = stamp(stat);
    stamps.set(name, expected);
    const mode = Number(stat.mode & 0o7777n);
    if (stat.isSymbolicLink()) {
      checkSnapshot(name === "state/workspace-plugin/skills" && fs.readlinkSync(location) === "/workspace/skills", "link");
      counts.links++;
      digest.update(JSON.stringify([name, mode, "link", "/workspace/skills"]) + "\n");
      return;
    }
    const folder = stat.isDirectory();
    checkSnapshot(folder || (!top && stat.isFile() && stat.nlink === 1n), "kind");
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const fd = fs.openSync(location, folder ? flags | fs.constants.O_DIRECTORY : flags);
    try {
      checkSnapshot(stamp(fs.fstatSync(fd, { bigint: true })) === expected, "changed");
      if (folder) {
        const identity = [stat.dev, stat.ino].join(":");
        checkSnapshot(!directories.has(identity), "alias");
        directories.add(identity);
        counts.directories++;
        digest.update(JSON.stringify([name, mode, "directory"]) + "\n");
        const base = process.platform === "linux" ? "/proc/self/fd/" + fd : location;
        const entries = fs.readdirSync(base, { encoding: "buffer" }).sort(Buffer.compare);
        for (const entry of entries) {
          const key = entry.toString();
          checkSnapshot(Buffer.from(key).equals(entry), "encoding");
          visit(name + "/" + key, path.join(base, key));
        }
      } else {
        const content = file(name, fd, Number(stat.size));
        digest.update(JSON.stringify([name, mode, "file", ...content]) + "\n");
      }
      checkSnapshot(stamp(fs.fstatSync(fd, { bigint: true })) === expected, "changed");
    } finally {
      fs.closeSync(fd);
    }
  }

  function verify() {
    checkSnapshot(canonical(root) === root, "root");
    for (const [name, expected] of stamps) {
      const stat = fs.lstatSync(path.join(root, name), { bigint: true });
      checkSnapshot(stamp(stat) === expected, "changed");
    }
  }

  stamps.set("", stamp(fs.lstatSync(root, { bigint: true })));
  for (const name of ["state", "workspace", "workbench-app"]) visit(name, path.join(root, name), true);
  const extra = path.join(root, "home");
  if (home) visit("home", extra, true);
  else checkSnapshot(!fs.lstatSync(extra, { throwIfNoEntry: false }), "scope");
  const receipt = { sha256: digest.digest("hex"), home, ...counts, ...facts.summary() };
  return { receipt, directories, verify };
}

export function inspectSnapshot(directory: string, home = false) {
  const source = capture(directory, home);
  source.verify();
  return source.receipt;
}

export function compareSnapshots(directory: string, restored: string, home = false) {
  const source = capture(directory, home);
  const copy = capture(restored, home);
  for (const id of source.directories) checkSnapshot(!copy.directories.has(id), "alias");
  checkSnapshot(source.receipt.sha256 === copy.receipt.sha256, "mismatch");
  copy.verify();
  source.verify();
  return source.receipt;
}

function command(args: string[]) {
  const home = args.at(-1) === "--home";
  if (home) args.pop();
  const [verb, directory, other] = args;
  checkSnapshot(directory && args.length <= 3, "usage");
  if (verb === "inspect" && other === undefined) return inspectSnapshot(directory, home);
  if (verb === "compare" && other) return compareSnapshots(directory, other, home);
  checkSnapshot(verb === "verify" && other && /^[0-9a-f]{64}$/.test(other), "usage");
  const receipt = inspectSnapshot(directory, home);
  checkSnapshot(receipt.sha256 === other, "mismatch");
  return receipt;
}

if (import.meta.filename === process.argv[1]) {
  try {
    process.stdout.write(JSON.stringify(command(process.argv.slice(2))) + "\n");
  } catch (error) {
    const reason = error instanceof SnapshotError ? error.message : "unreadable";
    process.stderr.write(JSON.stringify({ error: reason }) + "\n");
    process.exitCode = 1;
  }
}
