import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { DeviceStore } from "../../workbench/devices.ts";
import { client, timeout } from "./client.ts";

const temp = fs.realpathSync(tmpdir());

export function fixture(t: TestContext) {
  const cleanup: (() => Promise<void>)[] = [];
  const roots: string[] = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map(stop => stop()));
    } finally {
      for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    }
  });
  function scratch(prefix: string) {
    const path = fs.mkdtempSync(join(temp, prefix));
    roots.push(path);
    return path;
  }
  const directory = scratch("home-");
  const workspace = join(directory, "workspace");
  fs.mkdirSync(workspace, { mode: 0o700 });
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const computer = devices.createDevice("computer", "computer");
  const trigger = devices.createDevice("trigger", "trigger");
  const binding = randomUUID();
  const attempts: unknown[] = [];

  async function launch(mode: "create" | "resume", changes = {}, env = {}) {
    const options = { mode, directory, owner, binding, state: scratch("view-"), transport: scratch("io-"), ...changes };
    const { state, transport } = options;
    const child = fork(join(import.meta.dirname, "host.ts"), [], {
      env: {
        HOME: options.directory, TMPDIR: temp, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: join(options.directory, "workspace"),
        ALFRED_WORKBENCH_STATE: join(options.directory, "devices"), ...env,
      },
      execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"], timeout: 60_000, killSignal: "SIGKILL",
    });
    let log = "";
    child.stdout!.on("data", part => { log += part; });
    child.stderr!.on("data", part => { log += part; });
    const exited = once(child, "close");
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      for (const { token } of [owner, other, computer, trigger]) assert.ok(!log.includes(token));
    });
    child.on("message", message => {
      if (message && typeof message === "object" && "provider" in message) attempts.push(message);
    });
    async function next() {
      const reply = once(child, "message", { signal: timeout() });
      const closed = exited.then(() => { throw new Error("Service exited before responding"); });
      const [message] = await Promise.race([reply, closed]);
      return message;
    }
    const ready = next();
    child.send(options);
    const message = await ready;
    return { child, state, transport, message, next, exited };
  }

  async function refused(mode: "create" | "resume", changes = {}, env = {}) {
    const { message, exited, transport, state } = await launch(mode, changes, env);
    assert.equal(message.refused, true);
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(fs.readdirSync(transport), []);
    if ("failPublish" in changes) assert.deepEqual(fs.readdirSync(state), []);
  }

  async function start(mode: "create" | "resume", changes = {}) {
    const { child, state, transport, message, next, exited } = await launch(mode, changes);
    assert.ok(!message.refused, "Could not start private home at " + message.frames?.join(", "));
    const { workbench, command } = message;
    assert.equal(workbench, join(transport, "live", "workbench.sock"));
    assert.equal(command, join(transport, "live", "alfred.sock"));
    for (const path of [command, workbench]) {
      const stat = fs.lstatSync(path);
      assert.ok(stat.isSocket());
      assert.equal(stat.mode & 0o777, 0o600);
    }
    async function stop() {
      child.send("close");
      assert.deepEqual(await exited, [0, null]);
    }
    async function close() {
      await stop();
      assert.equal(fs.existsSync(command), false);
      assert.equal(fs.existsSync(workbench), false);
    }
    async function kill() {
      child.kill("SIGKILL");
      assert.deepEqual(await exited, [null, "SIGKILL"]);
    }
    return {
      ...client(workbench, command, owner), state, transport, workbench, command, close, stop,
      kill, next, release: () => child.send("release"),
      releaseDirect: () => child.send("release-direct"),
      pid: child.pid,
      async witness(reads: number) {
        const observed = next();
        child.send({ reads });
        return await observed;
      },
      finishTogether(...results: { attempt: number; success: boolean }[]) {
        child.send(results);
      },
      finish(attempt: number, success = true) {
        child.send({ attempt, success });
      },
      async change(action: "withdraw" | "replace" | "unlist" | "hide-catalogs") {
        const changed = next();
        child.send(action);
        assert.equal(await changed, action);
      },
    };
  }
  return { directory, workspace, owner, other, trigger, computer, binding, devices, attempts, scratch, start, refused };
}
