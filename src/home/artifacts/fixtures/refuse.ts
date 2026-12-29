import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";

import { captureArtifacts, openArtifacts, restoreArtifacts, type ArtifactManifest, type ArtifactSelection, type SealedReader } from "../index.ts";

export function refuseArchive(bytes: Buffer, destination: string, change: (value: ArtifactManifest) => void) {
  const newline = bytes.indexOf(10);
  const manifest: ArtifactManifest = JSON.parse(bytes.subarray(0, newline).toString());
  change(manifest);
  const forged = Buffer.concat([Buffer.from(JSON.stringify(manifest)), bytes.subarray(newline)]);
  const digest = createHash("sha256").update(forged).digest("hex");
  const existing = fs.existsSync(destination) ? fs.readFileSync(destination) : undefined;
  assert.throws(() => restoreArtifacts(forged, digest, destination), { message: "invalid artifact archive" });
  if (existing) assert.deepEqual(fs.readFileSync(destination), existing);
  else assert.equal(fs.existsSync(destination), false);
  const cold = destination + ".forged";
  fs.writeFileSync(cold, forged, { mode: 0o400, flag: "wx" });
  try {
    assert.throws(() => openArtifacts(cold, digest), { message: "artifact store unavailable" });
  } finally {
    fs.unlinkSync(cold);
  }
}

export async function refuse(
  input: ArtifactSelection, reader: SealedReader, bytes: Buffer, destination: string,
  change: (value: ArtifactSelection) => void,
) {
  const invalid = structuredClone(input);
  change(invalid);
  let reads = 0;
  const source = { ...reader, identity: async () => { reads++; return input.sourceId; } };
  await assert.rejects(captureArtifacts(invalid, source), { message: "invalid artifact source" });
  assert.equal(reads, 0);
  refuseArchive(bytes, destination, change);
}
