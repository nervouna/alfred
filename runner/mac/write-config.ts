// Writes the runner's config for the Mac install: the pairing JSON from standard
// input, the container executor and the work root, in a file only its owner can read.
// The folders of an existing config are kept (they are the owner's to write). It
// prints nothing of the pairing, and a refusal names a field and never quotes a value.
//
//   node write-config.ts <config file> <work root> <install dir>

import fs from "node:fs";

import { ConfigError, loadConfig } from "../config.ts";

const [file, workRoot, installDir, ...extra] = process.argv.slice(2);
if (!file || !workRoot || !installDir || extra.length > 0) {
  console.error("usage: node write-config.ts <config file> <work root> <install dir>");
  process.exit(2);
}

let pairing: unknown;
try {
  pairing = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  console.error("write-config: the pairing JSON on standard input is not valid JSON");
  process.exit(1);
}

let folders: unknown;
try {
  folders = (JSON.parse(fs.readFileSync(file, "utf8")) as { folders?: unknown }).folders;
} catch {
  // No config yet, or one that cannot be read: there is nothing to keep.
}

const staged = `${file}.new`;
try {
  fs.rmSync(staged, { force: true });
  fs.writeFileSync(staged, JSON.stringify({ pairing, workRoot, executor: "container", ...(folders === undefined ? {} : { folders }) }, null, 2), { mode: 0o600, flag: "wx" });
  loadConfig(staged, "darwin", { installDir });
  fs.renameSync(staged, file);
} catch (err) {
  fs.rmSync(staged, { force: true });
  console.error(`write-config: ${err instanceof ConfigError ? err.message : "the config could not be written"}`);
  process.exit(1);
}
