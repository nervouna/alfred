// The runner (runner/) as a child process, against a real hub behind a real
// workbench on a loopback port: the whole channel of docs/computers.md, with no
// fake on either side.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-runner-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");

const { startApi } = await import("../api/server.ts");
const { JobHub, JobError } = await import("./hub.ts");
const { DeviceStore } = await import("../workbench/devices.ts");
const { createHandler } = await import("../workbench/server.ts");

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const workspace = path.join(tmp, "workspace");
const workRoot = path.join(tmp, "work");
const socket = path.join(tmp, "api", "a.sock");
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(workRoot);
fs.mkdirSync(path.dirname(socket));

const devices = new DeviceStore(path.join(tmp, "app"));
const computer = devices.createDevice("laptop", "computer");

/** What a hub was sent through `receive`, in order. */
interface Spied {
  computerId: string;
  json: { bootId: string; seq: number; events: { type: string; jobId?: string; jobIds?: string[]; stoppedBy?: string | null }[] };
}

interface Stack {
  hub: InstanceType<typeof JobHub>;
  received: Spied[];
  server: http.Server;
  closeApi: () => Promise<void>;
}

let port = 0;
let stack: Stack;

async function startStack(): Promise<Stack> {
  const hub = new JobHub();
  const received: Spied[] = [];
  const receive = hub.receive.bind(hub);
  hub.receive = (computerId, json) => {
    received.push({ computerId, json: json as Spied["json"] });
    return receive(computerId, json);
  };
  const closeApi = await startApi({
    socket,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
    events: { lastId: () => 0, readSince: () => [], subscribe: () => () => {} },
    computers: hub,
  });
  const server = http.createServer(createHandler({ workspace, devices, apiSocket: socket, revokeCheckMs: 50 }));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  port = (server.address() as AddressInfo).port;
  return { hub, received, server, closeApi };
}

/** Takes Alfred away as its restart does: the front, the socket and the hub, with everything open on them. */
async function stopStack(s: Stack): Promise<void> {
  s.hub.close();
  s.server.closeAllConnections();
  await new Promise((resolve) => s.server.close(resolve));
  await s.closeApi();
}

// --- The runner child ---------------------------------------------------------------------

let child: ChildProcess | undefined;
let childOutput = "";

/** The child is stopped by its pid whatever happens, even when the process running the tests dies. */
function killChild(): void {
  if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
process.once("exit", killChild);

async function stopChild(): Promise<void> {
  const pid = child?.pid;
  if (!child || pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child?.once("exit", () => resolve()));
  // SIGTERM first: the runner stops the jobs it started before it goes.
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  const timer = setTimeout(killChild, 5000);
  await exited;
  clearTimeout(timer);
}

before(async () => {
  stack = await startStack();
  const config = path.join(tmp, "runner.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      pairing: { version: 1, server: `http://127.0.0.1:${port}`, access: { clientId: "e2e.access", clientSecret: "e2e-secret" }, device: computer },
      workRoot,
      backoffCeilingMs: 400,
      unenforcedProfiles: true,
    }),
    { mode: 0o600 },
  );
  child = spawn(process.execPath, ["runner/runner.ts", "--config", config], { cwd: REPO, stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH ?? "" } });
  child.stderr?.on("data", (d: Buffer) => (childOutput += d.toString()));
  await online(stack.hub);
});

after(async () => {
  try {
    await stopChild();
  } finally {
    killChild();
    await stopStack(stack).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function online(hub: InstanceType<typeof JobHub>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!hub.online(computer.id)) {
    if (Date.now() > deadline) throw new Error(`the runner did not connect; its stderr: ${childOutput}`);
    if (child?.exitCode !== null) throw new Error(`the runner exited: ${childOutput}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const spec = (argv: string[]) => ({ profile: "observe" as const, argv, timeoutMs: 60_000, outputCapBytes: 100_000 });

test("a command's exit code and both outputs come back through the hub", async () => {
  const result = await stack.hub.run(computer.id, spec(["sh", "-c", "echo hi; echo err >&2; exit 3"]), new AbortController().signal);
  assert.equal(result.code, 3);
  assert.equal(result.signal, null);
  assert.equal(result.stoppedBy, null);
  assert.equal(result.stdout.toString(), "hi\n");
  assert.equal(result.stderr.toString(), "err\n");
  assert.equal(result.truncated, false);
});

test("an aborted signal stops a sleeping job, and its exit says it was cancelled", async () => {
  const abort = new AbortController();
  const running = stack.hub.run(computer.id, spec(["sleep", "30"]), abort.signal);
  await new Promise((r) => setTimeout(r, 500));
  abort.abort();
  const result = await running;
  assert.equal(result.stoppedBy, "cancel");
  assert.equal(result.code, null);
  assert.ok(result.signal === "SIGTERM" || result.signal === "SIGKILL", String(result.signal));
});

test("when Alfred restarts mid-job, the runner reconnects, reports the job and is told to cancel it", async () => {
  const abandoned = stack.hub.run(computer.id, spec(["sleep", "30"]), new AbortController().signal);
  const outcome = abandoned.then(
    () => "resolved",
    (err: unknown) => (err instanceof JobError ? err.kind : "other"),
  );
  await new Promise((r) => setTimeout(r, 500));

  // Alfred's restart: the front, the socket and the hub are replaced, on the same port.
  await stopStack(stack);
  assert.equal(await outcome, "closed", "the old hub gave up on the job");
  stack = await startStack();
  await online(stack.hub);

  // The report names the job the runner still had, and the exit that follows says it was cancelled.
  const reportedAt = () => stack.received.flatMap((r) => r.json.events).find((e) => e.type === "report" && (e.jobIds?.length ?? 0) > 0);
  const deadline = Date.now() + 15_000;
  while (!reportedAt() || !stack.received.some((r) => r.json.events.some((e) => e.type === "exit"))) {
    if (Date.now() > deadline) throw new Error(`no report and exit after the restart; seen ${JSON.stringify(stack.received)}; runner: ${childOutput}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  const reported = reportedAt()?.jobIds ?? [];
  assert.equal(reported.length, 1);
  const exit = stack.received.flatMap((r) => r.json.events).find((e) => e.type === "exit");
  assert.equal(exit?.jobId, reported[0]);
  assert.equal(exit?.stoppedBy, "cancel");
  // The first batch of the new connection begins with the report.
  assert.equal(stack.received[0]?.json.events[0]?.type, "report");

  // The channel works after the restart.
  const again = await stack.hub.run(computer.id, spec(["sh", "-c", "echo back"]), new AbortController().signal);
  assert.equal(again.stdout.toString(), "back\n");
});
