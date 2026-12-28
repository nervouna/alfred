import assert from "node:assert/strict";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { z } from "zod";

import { digest, exercise, page } from "./image-fixtures.ts";

test("an independently rendered second page is the sole raster on the wire", async t => {
  const directory = process.env.ALFRED_SYNTHETIC_PAGE_DIR;
  assert.ok(directory && isAbsolute(directory), "ALFRED_SYNTHETIC_PAGE_DIR required");
  const folder = lstatSync(directory);
  assert.ok(folder.isDirectory() && !(folder.mode & 0o077));
  function read(name: string, limit: number) {
    const path = join(directory!, name);
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit);
    return readFileSync(path);
  }
  const hash = z.string().regex(/^[a-f0-9]{64}$/);
  const evidence = z.strictObject({
    sourceSha256: hash, page: z.literal(2), pages: z.literal(2), width: z.int().positive().max(512),
    height: z.literal(512), bytes: z.int().positive().max(65_536), sha256: hash,
  }).parse(JSON.parse(read("evidence.json", 1024).toString("utf8")));
  const pdf = read("source.pdf", 1_048_576);
  const png = read("page.png", 65_536);
  assert.ok(pdf.subarray(0, 5).equals(Buffer.from("%PDF-")));
  assert.equal(digest(pdf), evidence.sourceSha256);
  assert.equal(digest(png), evidence.sha256);
  assert.equal(png.length, evidence.bytes);
  assert.equal(png.readUInt32BE(16), evidence.width);
  assert.equal(png.readUInt32BE(20), evidence.height);
  const sample = page(png, evidence.sourceSha256, evidence.page, evidence.pages, evidence.width, evidence.height);
  await exercise(t, sample);
  t.diagnostic("page=2 pages=2 width=" + evidence.width + " height=512 bytes=" + evidence.bytes);
});
