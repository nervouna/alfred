import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import { request } from "./api/client.ts";

const repo = path.resolve(import.meta.dirname, "..");
const engines = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
const timeout = 30_000;
const blocker = `
  import assert from "node:assert/strict";
  import { registerHooks } from "node:module";
  import { Server } from "node:net";

  if (process.env.ALFRED_WORKBENCH_LISTEN !== "off") {
    Server.prototype.listen = () => assert.fail("Invalid workbench settings reached listen");
  }
  const prefixes = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/", "@mariozechner/pi-", "pi-", "chord-"];
  const attempts = [];
  const independent = !["run", "memory-scan", "auto"].includes(process.argv[2]);
  registerHooks({
    resolve(name, context, next) {
      if (prefixes.some(prefix => name.startsWith(prefix))) {
        attempts.push(name);
        throw new Error("Unavailable engine: " + name);
      }
      return next(name, context);
    },
    load(url, context, next) {
      if (independent && /\\/agent\\/(handler|memory-scan|auto-mode|tools|[^/]+-tools?)\\.ts$/.test(url)) {
        attempts.push(url);
        throw new Error("Unexpected agent module: " + url);
      }
      return next(url, context);
    },
  });
  const engines = ${JSON.stringify(engines)};
  for (const name of engines) await assert.rejects(import(name), { message: "Unavailable engine: " + name });
  assert.deepEqual(attempts, engines);
  attempts.length = 0;
  if (independent) process.once("exit", () => assert.deepEqual(attempts, []));
`;
const blocked = ["--import", "data:text/javascript," + encodeURIComponent(blocker)];

function scratch(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cli-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    HOME: root,
    ALFRED_STATE_DIR: path.join(root, "state"),
    ALFRED_WORKSPACE: path.join(root, "workspace"),
    ALFRED_API_SOCKET: path.join(root, "api.sock"),
    ALFRED_WORKBENCH_SOCKET: path.join(root, "wb.sock"),
    ALFRED_WORKBENCH_LISTEN: "off",
  };
}

function cli(env: NodeJS.ProcessEnv, args: string[], preload = blocked) {
  const permissions = ["--permission", "--allow-fs-read=.", "--allow-fs-read=" + env.HOME];
  const result = spawnSync(process.execPath, [...permissions, ...preload, "src/cli.ts", ...args], {
    cwd: repo, env, encoding: "utf8", timeout, killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function loaderDiagnostic(pid: number): string {
  if (!/^24\.[0-2]\./.test(process.versions.node)) return "";
  return `(node:${pid}) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time\n` +
    "(Use `node --trace-warnings ...` to show where the warning was created)\n";
}

test("status, usage and device listing give the same answers without loading agent engines", t => {
  const env = scratch(t);
  for (const name of engines) assert.ok(import.meta.resolve(name).startsWith("file:"));
  const app = path.join(env.ALFRED_STATE_DIR, "app");
  fs.mkdirSync(app, { recursive: true });
  const file = path.join(app, "devices.json");
  const device = { id: "abc123", name: "fixture", role: "trigger", createdAt: "2025-01-01T00:00:00Z", tokenSha256: "0".repeat(64) };
  const source = JSON.stringify({ devices: [device] });
  fs.writeFileSync(file, source);

  function compare(args: string[], status = 0) {
    const installed = cli(env, args, []);
    const isolated = cli(env, args);
    for (const result of [installed, isolated]) {
      assert.equal(result.status, status);
      assert.equal(result.stderr, loaderDiagnostic(result.pid));
    }
    assert.ok(installed.stdout === isolated.stdout);
    return isolated.stdout;
  }

  const status = compare(["status"]);
  assert.ok(status.includes("state dir: " + env.ALFRED_STATE_DIR + "\nworkspace: " + env.ALFRED_WORKSPACE));
  assert.ok(status.includes("api: " + env.ALFRED_API_SOCKET + ", not answering"));
  assert.ok(status.endsWith("heartbeat: none\n"));
  const heartbeat = path.join(env.ALFRED_STATE_DIR, "workbench", "status.json");
  const at = new Date().toISOString();
  fs.mkdirSync(path.dirname(heartbeat));
  fs.writeFileSync(heartbeat, JSON.stringify({ pid: 42, startedAt: at, updatedAt: at, stoppedAt: at }));
  const stopped = cli({ ...env, ALFRED_API_SOCKET: "off" }, ["status"]);
  assert.equal(stopped.status, 0);
  assert.equal(stopped.stderr, loaderDiagnostic(stopped.pid));
  assert.ok(stopped.stdout.includes("api: off (ALFRED_API_SOCKET=off)\nheartbeat: down, pid 42"));
  assert.ok(stopped.stdout.endsWith("stopped cleanly at " + at + "\n"));
  const usage = compare([]);
  assert.match(usage, /^usage: node src\/cli.ts <command>/);
  assert.equal(compare(["unknown"], 1), usage);
  assert.ok(/abc123\s+fixture\s+trigger/.test(compare(["devices"])));
  assert.ok(fs.readFileSync(file, "utf8") === source);
});

test("the CLI still requires Access on TCP and refuses a non-loopback development listener", t => {
  const env = { ...scratch(t), ALFRED_WORKBENCH_LISTEN: "0.0.0.0:8787" };
  const normal = cli(env, ["workbench"]);
  assert.equal(normal.status, 1);
  assert.match(normal.stderr, /the TCP listener needs CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD and ALFRED_WORKBENCH_OWNER_EMAIL/);
  const dev = cli(env, ["workbench", "--dev"]);
  assert.equal(dev.status, 1);
  assert.match(dev.stderr, /it listens on loopback only/);
  assert.deepEqual(fs.readdirSync(env.HOME), []);
});

test("the engine-free workbench serves a private socket, requires a device and exits cleanly", async t => {
  const env = scratch(t);
  fs.mkdirSync(env.ALFRED_WORKSPACE);
  const child = spawn(process.execPath, [...blocked, "src/cli.ts", "workbench"], {
    cwd: repo, env, timeout, killSignal: "SIGKILL",
  });
  const closed = once(child, "close");
  try {
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const listening = await lines.next();
    assert.ok(!listening.done && listening.value.endsWith("workbench listening on " + env.ALFRED_WORKBENCH_SOCKET));
    const push = await lines.next();
    assert.ok(!push.done && push.value.includes("push is off:"));
    const socket = env.ALFRED_WORKBENCH_SOCKET;
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    const page = await request(socket, "GET", "/sessions", undefined, { signal: AbortSignal.timeout(5000) });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes("<h1>会话</h1>"));
    const denied = await request(socket, "GET", "/api/ping", undefined, { signal: AbortSignal.timeout(5000) });
    assert.equal(denied.status, 401);
    assert.deepEqual(JSON.parse(denied.body), { error: "A paired device's token is required." });
    assert.ok(child.kill("SIGTERM"));
    const stopping = await lines.next();
    assert.ok(!stopping.done && stopping.value.includes("workbench stopping"));
    assert.deepEqual(await closed, [0, null]);
    assert.equal(fs.existsSync(socket), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test("commands requiring the legacy engine report its absence before creating state or taking locks", t => {
  const env = scratch(t);
  for (const command of ["run", "memory-scan", "auto"]) {
    const result = cli(env, [command]);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /ERROR\s+Unavailable engine: @anthropic-ai\/claude-agent-sdk/);
    assert.equal(result.stdout, "");
    assert.deepEqual(fs.readdirSync(env.HOME), []);
  }
});
