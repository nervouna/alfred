// Writes the runner's config for the Linux install: the pairing JSON from
// standard input, the systemd executor and the work root, in a file only its
// owner can read. It prints nothing of the pairing, and a refusal names a field
// and never quotes a value. Usage: node write-config.ts <file> <work root>

import fs from "node:fs";

import { ConfigError, loadConfig } from "../config.ts";

const [file, workRoot, ...extra] = process.argv.slice(2);
if (!file || !workRoot || extra.length > 0) {
  console.error("usage: node write-config.ts <file> <work root>");
  process.exit(2);
}

let pairing: unknown;
try {
  pairing = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  console.error("write-config: the pairing JSON on standard input is not valid JSON");
  process.exit(1);
}

const staged = `${file}.new`;
try {
  fs.rmSync(staged, { force: true });
  fs.writeFileSync(staged, JSON.stringify({ pairing, workRoot, executor: "systemd" }, null, 2), { mode: 0o600, flag: "wx" });
  loadConfig(staged, "linux");
  fs.renameSync(staged, file);
} catch (err) {
  fs.rmSync(staged, { force: true });
  console.error(`write-config: ${err instanceof ConfigError ? err.message : "the config could not be written"}`);
  process.exit(1);
}
