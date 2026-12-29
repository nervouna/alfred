import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { type ArtifactSelection, type BlobRef, Manifest, checkReferences, parseSelection } from "./manifest.ts";

export type { ArtifactSelection, ArtifactManifest } from "./manifest.ts";

export interface SealedReader {
  identity(): Promise<string>;
  parent(version: string): Promise<string | null>;
  show(documentId: string, version: string, path: string): Promise<Uint8Array | undefined>;
  current(path: string): Promise<Uint8Array | undefined>;
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function captureArtifacts(input: ArtifactSelection, reader: SealedReader) {
  try {
    const selection = parseSelection(input);
    const blobs = new Map<string, Buffer>();

    async function checkSource() {
      if (await reader.identity() !== selection.sourceId) throw new Error("source changed");
    }

    async function collect(data: Uint8Array | undefined): Promise<BlobRef> {
      if (!(data instanceof Uint8Array)) throw new Error("missing data");
      const bytes = Buffer.from(data);
      await checkSource();
      const digest = sha256(bytes);
      blobs.set(digest, bytes);
      return { sha256: digest, size: bytes.length };
    }

    await checkSource();
    for (const { version, parent } of selection.parents) {
      if (await reader.parent(version) !== parent) throw new Error("parent mismatch");
      await checkSource();
    }
    const documents = [];
    for (const entry of selection.documents) {
      const current = await collect(await reader.current(entry.document.path));
      documents.push({ ...entry, current });
    }
    const revisions = [];
    for (const revision of selection.revisions) {
      const data = await reader.show(revision.documentId, revision.version, revision.path);
      revisions.push({ ...revision, blob: await collect(data) });
    }
    const files = [];
    for (const file of selection.files) {
      const blob = await collect(await reader.current(file.path));
      files.push({ ...file, blob });
    }

    if (!isDeepStrictEqual(input, selection)) throw new Error("metadata changed");
    const manifest = Manifest.parse({ ...selection, format: 1, documents, revisions, files });
    checkReferences(manifest);
    const header = Buffer.from(JSON.stringify(manifest) + "\n");
    const bytes = Buffer.concat([header, ...blobs.values()]);
    return { bytes, sha256: sha256(bytes) };
  } catch {
    throw new Error("invalid artifact source");
  }
}

function verify(bytes: Buffer, expectedSha256: string) {
  if (sha256(bytes) !== expectedSha256) throw new Error("checksum mismatch");
  const newline = bytes.indexOf(10);
  if (newline === -1) throw new Error("missing manifest");
  const header = bytes.subarray(0, newline);
  const manifest = Manifest.parse(JSON.parse(header.toString("utf8")));
  if (!header.equals(Buffer.from(JSON.stringify(manifest)))) throw new Error("invalid manifest");
  checkReferences(manifest);

  const blobs = new Map<string, Buffer>();
  let offset = newline + 1;
  function check(ref: BlobRef) {
    let data = blobs.get(ref.sha256);
    if (!data) {
      data = bytes.subarray(offset, offset + ref.size);
      if (sha256(data) !== ref.sha256) throw new Error("invalid blob");
      blobs.set(ref.sha256, data);
      offset += ref.size;
    }
    if (data.length !== ref.size) throw new Error("invalid size");
  }
  for (const entry of manifest.documents) check(entry.current);
  for (const revision of manifest.revisions) check(revision.blob);
  for (const file of manifest.files) check(file.blob);
  if (offset !== bytes.length) throw new Error("unreferenced data");
  return { manifest, blobs };
}

function privateParent(destination: string) {
  const dir = path.dirname(destination);
  if (!path.isAbsolute(destination) || path.normalize(destination) !== destination || fs.realpathSync(dir) !== dir) {
    throw new Error("invalid destination");
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error("not private");
  return dir;
}

const noFollow = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function lookup(name: string) {
  return fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
}

function sameFile(left: fs.BigIntStats | undefined, right: fs.BigIntStats) {
  return left?.dev === right.dev && left.ino === right.ino;
}

function privateFile(stat: fs.BigIntStats) {
  return stat.isFile() && Number(stat.uid) === process.getuid?.() && (stat.mode & 0o7777n) === 0o400n;
}

function readPrivate(file: string) {
  privateParent(file);
  const target = lookup(file);
  if (!target?.isFile()) throw new Error("invalid file");
  const fd = fs.openSync(file, noFollow);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(target, stat) || !privateFile(stat) || stat.nlink !== 1n) throw new Error("invalid file");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function stagePath(destination: string, digest: string, file: fs.BigIntStats) {
  const key = JSON.stringify([path.basename(destination), digest, String(file.dev), String(file.ino)]);
  const folder = ".artifact-" + sha256(Buffer.from(key));
  return path.join(path.dirname(destination), folder, "data");
}

function ownsStage(stage: string, file: fs.BigIntStats) {
  const folder = lookup(path.dirname(stage));
  if (!folder?.isDirectory() || folder.uid !== file.uid || (folder.mode & 0o7777n) !== 0o700n) return false;
  return sameFile(lookup(stage), file);
}

function discardStage(stage: string, file: fs.BigIntStats) {
  if (!ownsStage(stage, file)) return;
  try {
    fs.unlinkSync(stage);
    fs.rmdirSync(path.dirname(stage));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function finishPublication(destination: string, target: fs.BigIntStats, digest: string, bytes: Buffer) {
  const stage = stagePath(destination, digest, target);
  if (!ownsStage(stage, target)) return;
  const fd = fs.openSync(destination, noFollow);
  try {
    const current = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(current, target) || !privateFile(current) || current.nlink !== 2n) return;
    if (fs.readFileSync(fd).equals(bytes)) discardStage(stage, target);
  } finally {
    fs.closeSync(fd);
  }
}

function existingSnapshot(destination: string, digest: string, bytes: Buffer) {
  const target = lookup(destination);
  if (!target) return false;
  if (privateFile(target) && target.nlink === 2n) finishPublication(destination, target, digest, bytes);
  if (!readPrivate(destination).equals(bytes)) throw new Error("occupied destination");
  return true;
}

function prepareStage(destination: string, digest: string, bytes: Buffer) {
  const temporary = path.join(path.dirname(destination), randomUUID());
  const fd = fs.openSync(temporary, "wx", 0o400);
  let file: fs.BigIntStats | undefined;
  try {
    try {
      file = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!readPrivate(temporary).equals(bytes) || !sameFile(lookup(temporary), file)) throw new Error("incomplete write");
    const stage = stagePath(destination, digest, file);
    const folder = path.dirname(stage);
    fs.mkdirSync(folder, { mode: 0o700 });
    try {
      fs.renameSync(temporary, stage);
    } catch (error) {
      fs.rmdirSync(folder);
      throw error;
    }
    return { file, stage };
  } finally {
    if (file && sameFile(lookup(temporary), file)) fs.unlinkSync(temporary);
  }
}

function publish(bytes: Buffer, digest: string, destination: string) {
  privateParent(destination);
  if (existingSnapshot(destination, digest, bytes)) return;
  const { stage, file } = prepareStage(destination, digest, bytes);
  try {
    fs.linkSync(stage, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    discardStage(stage, file);
  }
  if (!existingSnapshot(destination, digest, bytes)) throw new Error("incomplete publication");
}

export function restoreArtifacts(input: Uint8Array, expectedSha256: string, destination: string) {
  let bytes: Buffer;
  try {
    if (!(input instanceof Uint8Array)) throw new Error("missing archive");
    bytes = Buffer.from(input);
    verify(bytes, expectedSha256);
  } catch {
    throw new Error("invalid artifact archive");
  }
  try {
    publish(bytes, expectedSha256, destination);
  } catch {
    throw new Error("artifact store unavailable");
  }
}

export function openArtifacts(destination: string, expectedSha256: string) {
  function load() {
    try {
      return verify(readPrivate(destination), expectedSha256);
    } catch {
      throw new Error("artifact store unavailable");
    }
  }
  const { manifest } = load();
  function read(digest: string) {
    const data = load().blobs.get(digest);
    if (!data) throw new Error("artifact store unavailable");
    return Buffer.from(data);
  }
  return { manifest, read };
}
