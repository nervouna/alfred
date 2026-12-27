import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";

import { DeviceStore } from "../../workbench/devices.ts";
import { note, pdf, request } from "./fixture.ts";
import { printNote, type PrintApproval, type PrintHost } from "./index.ts";

interface Trial {
  root: string;
  live: ReturnType<PrintHost["current"]>;
  approval: PrintApproval;
}

const point = process.argv[2];
const { root, live, approval }: Trial = JSON.parse(fs.readFileSync(0, "utf8"));
const devices = new DeviceStore(join(root, "devices"));
const host: PrintHost = {
  root,
  now: () => approval.issuedAt,
  current: () => {
    if (point === "publication" && fs.existsSync(join(root, "state", "events", "events.jsonl"))) process.kill(process.pid, "SIGKILL");
    return live;
  },
  approved: () => approval,
  authorizeApp: id => devices.list().some(device => device.id === id && !device.role && !device.revokedAt),
  containsCredential: value => value !== note + "\n" + JSON.stringify(request),
  render: async (source, file) => {
    assert.notEqual(point, "duplicate");
    assert.equal(fs.readFileSync(source, "utf8"), note);
    fs.writeFileSync(file, pdf, { flag: "wx", mode: 0o600 });
    return { bytes: pdf.length };
  },
};

const result = await printNote(host, request, new AbortController().signal);
if (point === "receipt") {
  assert.equal(result.outcome, "printed");
  process.kill(process.pid, "SIGKILL");
}
assert.equal(point, "duplicate");
assert.deepEqual(result, { outcome: "uncertain" });
