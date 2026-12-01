import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { PairingSchema } from "../api/schema.ts";
import { DeviceStore } from "../workbench/devices.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const CLI = path.join(import.meta.dirname, "..", "cli.ts");

/** The CLI in a scratch state dir, with the pairing settings it needs. */
function cli(dir: string, ...args: string[]) {
  const env = {
    ...process.env,
    ALFRED_STATE_DIR: path.join(dir, "state"),
    ALFRED_WORKSPACE: path.join(dir, "workspace"),
    ALFRED_WORKBENCH_STATE: path.join(dir, "app"),
    ALFRED_WORKBENCH_URL: "https://alfred.example.com",
    CF_ACCESS_SERVICE_CLIENT_ID: "client.access",
    CF_ACCESS_SERVICE_CLIENT_SECRET: "secret-0123456789",
  };
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
}

test("pair --computer creates a computer device and prints its pairing JSON once, with no QR code", () => {
  const dir = path.join(tmp, "a");
  const out = cli(dir, "pair", "--computer", "--name", "build box");
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "one line: the JSON, no QR code or note");
  const pairing = PairingSchema.parse(JSON.parse(lines[0] ?? ""));
  const store = new DeviceStore(path.join(dir, "app"));
  const devices = store.list();
  assert.equal(devices.length, 1);
  assert.deepEqual({ id: devices[0]?.id, name: devices[0]?.name, role: devices[0]?.role }, { id: pairing.device.id, name: "build box", role: "computer" });
  assert.equal(store.authenticate(pairing.device.token)?.role, "computer");

  const listed = cli(dir, "devices");
  assert.match(listed.stdout, new RegExp(`${pairing.device.id}\\s+build box\\s+computer`));
});

test("pair --computer names the device computer by default, takes --json, and refuses --trigger with it", () => {
  const dir = path.join(tmp, "b");
  const out = cli(dir, "pair", "--computer", "--json");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(new DeviceStore(path.join(dir, "app")).list()[0]?.name, "computer");
  const both = cli(dir, "pair", "--computer", "--trigger");
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /usage: pair/);
  assert.equal(new DeviceStore(path.join(dir, "app")).list().length, 1, "the refused command left no device");
});
