import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { renderPdf } from "../../pdf.ts";
import { fixture, hash, request, scratch } from "./fixture.ts";
import { printNote } from "./index.ts";

function unselectedImage() {
  const image = Buffer.alloc(54 + 120 * 29);
  image.write("BM");
  image.writeUInt32LE(image.length, 2);
  image.writeUInt32LE(54, 10);
  image.writeUInt32LE(40, 14);
  image.writeUInt32LE(40, 18);
  image.writeUInt32LE(29, 22);
  image.writeUInt16LE(1, 26);
  image.writeUInt16LE(24, 28);
  image.fill(0x77, 54);
  return image;
}

test("a different Unicode note renders as a single page using the default renderer", async (t) => {
  const content = "# 旅行札记\n\nA short résumé of the day.";
  const f = fixture(t, scratch(), content);
  const original = f.approve();
  const result = await printNote({ ...f.host, render: undefined }, request, f.controller.signal);
  assert.ok(result.outcome === "printed");
  const pdf = fs.readFileSync(f.output);
  assert.equal(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length, 1);
  assert.equal(result.receipt.sha256, hash(pdf));
  assert.equal(hash(fs.readFileSync(f.source)), original.sha256);
});

test("the two-page PDF excludes an unselected image beside the note", async (t) => {
  assert.equal(process.platform, "linux");
  const destination = process.env.ALFRED_PRINT_CHECK_OUTPUT;
  assert.ok(destination && path.isAbsolute(destination) && destination.endsWith(".pdf"));
  const parent = path.dirname(destination);
  assert.equal(fs.realpathSync.native(parent), parent);
  assert.equal(path.join(parent, path.basename(destination)), destination);
  const directory = fs.lstatSync(parent);
  assert.ok(directory.isDirectory() && directory.uid === process.geteuid!() && !(directory.mode & 0o077));
  const root = scratch();
  const notes = path.join(root, "workspace", "notes");
  const local = path.join(notes, "other.bmp");
  const frame = path.join(notes, "frame.txt");
  const content = [
    "# ALFREDPAGEONE", "", "第一页 Café", "",
    "![Local](other.bmp)", "", "![Remote](https://example.invalid/remote.png)", "",
    "![Absolute](" + pathToFileURL(local).href + ")", "",
    '<iframe src="' + pathToFileURL(frame).href + '"></iframe>', "",
    '<script>document.body.innerHTML="SCRIPTEXECUTED"</script>', "",
    '<div style="break-before: page">ALFREDPAGETWO</div>', "", "第二页 résumé",
  ].join("\n");
  const f = fixture(t, root, content);
  f.host.render = renderPdf;
  const image = unselectedImage();
  fs.writeFileSync(local, image, { mode: 0o600 });
  fs.writeFileSync(frame, "EXCLUDEDRESOURCE", { mode: 0o600 });
  f.approve();
  const result = await f.execute();
  assert.ok(result.outcome === "printed");
  const pdf = fs.readFileSync(f.output);
  assert.equal(result.receipt.sha256, hash(pdf));
  assert.equal(result.receipt.bytes, pdf.length);
  assert.deepEqual(await f.execute(), result);
  assert.equal(fs.readFileSync(f.source, "utf8"), content);
  assert.ok(fs.readFileSync(local).equals(image));
  assert.equal(fs.readFileSync(frame, "utf8"), "EXCLUDEDRESOURCE");
  const objects = pdf.toString("latin1");
  assert.equal(objects.match(/\/Type\s*\/Page\b/g)?.length, 2);
  assert.equal(/\/Width 40\s*\/Height 29\b/.test(objects), false, "Unselected image was embedded");
  const current = fs.lstatSync(parent);
  assert.equal(fs.realpathSync.native(parent), parent);
  assert.ok(current.ino === directory.ino && current.dev === directory.dev && !(current.mode & 0o077));
  fs.writeFileSync(destination, pdf, { flag: "wx", mode: 0o600, flush: true });
});
