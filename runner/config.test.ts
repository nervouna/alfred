import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { ConfigError, DEFAULT_BACKOFF_CEILING_MS, DEFAULT_OUTAGE_QUEUE_BYTES, loadConfig } from "./config.ts";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-config-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const TOKEN = "Zk3_aQ9-xT0pL7vB2mN5cR8dF1gH4jK6sW3yE9uI0oA";
const SECRET = "access-secret-value-that-must-not-leak";
const workRoot = path.join(dir, "work");
fs.mkdirSync(workRoot);

function pairing(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, server: "https://alfred.example.com", access: { clientId: "abc123.access", clientSecret: SECRET }, device: { id: "x7k2p9", token: TOKEN }, ...over };
}

let n = 0;
function write(content: unknown, mode = 0o600): string {
  const file = path.join(dir, `config-${n++}.json`);
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
  fs.chmodSync(file, mode);
  return file;
}

function refusal(file: string): string {
  try {
    loadConfig(file);
  } catch (err) {
    assert.ok(err instanceof ConfigError, "a ConfigError, not another error");
    assert.ok(!err.message.includes(TOKEN) && !err.message.includes(SECRET), "the message carries no secret");
    return err.message;
  }
  return assert.fail("the config was accepted");
}

test("unenforcedProfiles is false unless the file says true, and only a boolean is accepted", () => {
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot })).unenforcedProfiles, false);
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot, unenforcedProfiles: true })).unenforcedProfiles, true);
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot, unenforcedProfiles: false })).unenforcedProfiles, false);
  assert.match(refusal(write({ pairing: pairing(), workRoot, unenforcedProfiles: "true" })), /unenforcedProfiles must be true or false/);
  assert.match(refusal(write({ pairing: pairing(), workRoot, unenforcedProfiles: 1 })), /unenforcedProfiles must be true or false/);
});

test("a valid config loads with the default limits", () => {
  const config = loadConfig(write({ pairing: pairing(), workRoot }));
  assert.equal(config.server, "https://alfred.example.com");
  assert.equal(config.deviceToken, TOKEN);
  assert.equal(config.accessClientId, "abc123.access");
  assert.equal(config.workRoot, workRoot);
  assert.equal(config.outageQueueBytes, DEFAULT_OUTAGE_QUEUE_BYTES);
  assert.equal(config.backoffCeilingMs, DEFAULT_BACKOFF_CEILING_MS);
  assert.equal(DEFAULT_OUTAGE_QUEUE_BYTES, 8 * 1024 * 1024);
  assert.equal(DEFAULT_BACKOFF_CEILING_MS, 60_000);
  const custom = loadConfig(write({ pairing: pairing(), workRoot, outageQueueBytes: 1000, backoffCeilingMs: 5000 }));
  assert.equal(custom.outageQueueBytes, 1000);
  assert.equal(custom.backoffCeilingMs, 5000);
});

test("http is accepted for a loopback host only", () => {
  for (const server of ["http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:9000"]) {
    assert.equal(loadConfig(write({ pairing: pairing({ server }), workRoot })).server, server);
  }
  for (const server of ["http://alfred.example.com", "http://192.168.1.5:8080", "http://10.0.0.1"]) {
    assert.match(refusal(write({ pairing: pairing({ server }), workRoot })), /pairing\.server/);
  }
});

test("a missing, unreadable-as-JSON or invalid config is refused, naming the problem and no token", () => {
  assert.match(refusal(path.join(dir, "absent.json")), /missing/);
  assert.match(refusal(write(`{"pairing": {"device": {"token": "${TOKEN}" oops`)), /not valid JSON/);
  assert.match(refusal(write([])), /must be an object/);
  assert.match(refusal(write({ workRoot })), /pairing must be an object/);
  assert.match(refusal(write({ pairing: pairing({ device: { id: "x7k2p9", token: "short" } }), workRoot })), /pairing\.device\.token/);
  assert.match(refusal(write({ pairing: pairing({ access: { clientId: "no-suffix", clientSecret: SECRET } }), workRoot })), /clientId/);
  assert.match(refusal(write({ pairing: pairing({ version: 2 }), workRoot })), /version/);
  assert.match(refusal(write({ pairing: pairing({ server: "https://alfred.example.com/path" }), workRoot })), /pairing\.server/);
  assert.match(refusal(write({ pairing: pairing() })), /workRoot/);
  assert.match(refusal(write({ pairing: pairing(), workRoot: "relative/dir" })), /workRoot/);
  assert.match(refusal(write({ pairing: pairing(), workRoot: path.join(dir, "nowhere") })), /workRoot/);
  assert.match(refusal(write({ pairing: pairing(), workRoot, outageQueueBytes: -1 })), /outageQueueBytes/);
  assert.match(refusal(write({ pairing: pairing(), workRoot, backoffCeilingMs: "soon" })), /backoffCeilingMs/);
  assert.match(refusal(write({ pairing: pairing(), workRoot, extra: 1 })), /unknown key/);
});

test("a config readable by group or others is refused, with no token in the message", { skip: process.platform !== "linux" && process.platform !== "darwin" }, () => {
  for (const mode of [0o644, 0o640, 0o604, 0o660]) {
    assert.match(refusal(write({ pairing: pairing(), workRoot }, mode)), /readable by group or others/, mode.toString(8));
  }
  assert.ok(loadConfig(write({ pairing: pairing(), workRoot }, 0o400)));
});

test("executor is process-group unless the file says systemd, which needs Linux and cannot be combined with unenforcedProfiles", () => {
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot })).executor, "process-group");
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot, executor: "process-group" }), "darwin").executor, "process-group");
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot, executor: "systemd" }), "linux").executor, "systemd");
  const refused = (content: unknown, platform: NodeJS.Platform): string => {
    try {
      loadConfig(write(content), platform);
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      assert.ok(!err.message.includes(TOKEN) && !err.message.includes(SECRET));
      return err.message;
    }
    return assert.fail("the config was accepted");
  };
  assert.match(refused({ pairing: pairing(), workRoot, executor: "systemd" }, "darwin"), /needs Linux/);
  assert.match(refused({ pairing: pairing(), workRoot, executor: "systemd" }, "win32"), /needs Linux/);
  assert.match(refused({ pairing: pairing(), workRoot, executor: "systemd", unenforcedProfiles: true }, "linux"), /unenforcedProfiles/);
  assert.match(refused({ pairing: pairing(), workRoot, executor: "docker" }, "linux"), /executor must be/);
  assert.match(refused({ pairing: pairing(), workRoot, executor: 1 }, "linux"), /executor must be/);
  // The generic executor may still run unenforced, for local tests.
  assert.equal(loadConfig(write({ pairing: pairing(), workRoot, unenforcedProfiles: true })).executor, "process-group");
});
