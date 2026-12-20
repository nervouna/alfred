import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { PairingSchema } from "../../src/api/schema.ts";
import { pushes, type LivePlan } from "./inventory.ts";
import { output, start } from "./process.ts";
import { liveEvidence, type TestResult } from "./results.ts";

export interface Service {
  finished: Promise<number>;
  pairing: Promise<unknown>;
  stop(): Promise<number>;
  live?: ReturnType<typeof liveOutput>;
}

export function serviceCommand(dir: string, seeds: string[], key?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin", HOME: join(dir, "home"), ALFRED_STATE_DIR: join(dir, "state"), ALFRED_WORKSPACE: join(dir, "ws"),
  };
  if (key !== undefined) {
    if (!key.trim()) throw new Error("Missing service input");
    env.ALFRED_PROVIDER = "openai";
    env.ALFRED_CHAT_PROVIDER = "openai";
    env.ALFRED_OPENAI_API_KEY = key;
  }
  return { env, argv: [process.execPath, "scripts/app-dev.ts", key ? "--ui-live" : "--ui-fixture", ...seeds] };
}

export function liveOutput(plan: LivePlan) {
  const ready = Promise.withResolvers<void>();
  let failed = false;
  let buffer = "";
  let done = 0;
  let stopped = 0;
  let result: TestResult["live"];
  const complete = () => done === plan.answers && stopped === plan.stopped;
  function feed(chunk: string) {
    if (failed) return;
    buffer += chunk;
    try {
      if (buffer.length > 4096) throw new Error("Oversized record");
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (result) throw new Error("Unexpected record");
        if (line === "[ui-live] done") done++;
        else if (line === "[ui-live] stopped") stopped++;
        else if (complete() && line.startsWith("[ui-live] {")) {
          result = liveEvidence.parse(JSON.parse(line.slice("[ui-live] ".length)));
        } else throw new Error("Invalid progress");
        if (complete()) ready.resolve();
        if (done > plan.answers || stopped > plan.stopped) throw new Error("Unexpected progress");
      }
    } catch {
      failed = true;
      buffer = "";
      ready.resolve();
    }
  }
  function finish() {
    if (failed || buffer || !result || result.answers !== done || result.stopped !== stopped) throw new Error("Missing live evidence");
    return result;
  }
  return { feed, finish, ready: ready.promise };
}

export function fixture(dir: string, seeds: string[], signal: AbortSignal, timeout: number, paid?: { key: string; plan: LivePlan }): Service {
  for (const name of ["home", "state", "ws"]) mkdirSync(join(dir, name));
  const live = paid ? liveOutput(paid.plan) : undefined;
  const line = Promise.withResolvers<unknown>();
  const synthetic = Promise.withResolvers<void>();
  let marker = "";
  let buffer = "";
  let paired = false;
  const command = serviceCommand(dir, seeds, paid?.key);
  const child = start(command.argv, {
    env: command.env,
    cwd: process.cwd(), signal, timeout,
    error: live ? undefined : chunk => {
      if (marker.length > 65536) return;
      marker += chunk;
      if (/^\[ui-fixture\] synthetic\r?\n/m.test(marker)) synthetic.resolve();
    },
    output(chunk) {
      if (paired) return live?.feed(chunk);
      buffer += chunk;
      if (buffer.length > 65536) {
        paired = true;
        line.reject(new Error("Missing pairing"));
        return;
      }
      const match = /^\[pairing\] (\{.*\})\r?\n/m.exec(buffer);
      if (!match) return;
      paired = true;
      try {
        line.resolve(JSON.parse(match[1]!));
        live?.feed(buffer.slice(match.index + match[0].length));
      } catch {
        line.reject(new Error("Invalid pairing"));
      }
      buffer = "";
    },
  });
  const pairing = live ? line.promise : Promise.all([line.promise, synthetic.promise]).then(([value]) => value);
  return { ...child, pairing, live };
}

export async function withFixture(service: Service, signal: AbortSignal, run: (pairing: unknown, signal: AbortSignal) => Promise<void>) {
  const early = new AbortController();
  const active = AbortSignal.any([early.signal, signal]);
  void service.finished.then(() => early.abort());
  const ready = AbortSignal.any([active, AbortSignal.timeout(60_000)]);
  try {
    ready.throwIfAborted();
    const stopped = new Promise<never>((_, reject) => {
      ready.addEventListener("abort", () => reject(new Error("Service unavailable")), { once: true });
    });
    const pairing = PairingSchema.parse(await Promise.race([service.pairing, stopped]));
    active.throwIfAborted();
    await run(pairing, active);
    if (service.live) {
      const deadline = AbortSignal.any([active, AbortSignal.timeout(120_000)]);
      deadline.throwIfAborted();
      const stopped = new Promise<never>((_, reject) => {
        deadline.addEventListener("abort", () => reject(new Error("Live service unavailable")), { once: true });
      });
      await Promise.race([service.live.ready, stopped]);
    }
    active.throwIfAborted();
  } finally {
    if (await service.stop() !== 0) throw new Error("Service shutdown failed");
  }
}

interface PushHost {
  verify(): Promise<void>;
  execute(argv: string[]): Promise<string>;
}

const markerCommand = `
const fs = require("node:fs");
const [dir, expected, action] = process.argv.slice(1);
const root = fs.lstatSync(dir, { bigint: true });
if (!root.isDirectory() || root.uid !== BigInt(process.getuid())) process.exit(1);
process.chdir(dir);
if (fs.statSync(".", { bigint: true }).ino !== root.ino) process.exit(1);
const files = { directory: root.dev + "-" + root.ino };
function record(name) {
  const stat = fs.lstatSync(name, { bigint: true });
  if (!stat.isFile() || stat.uid !== root.uid || stat.nlink !== 1n) process.exit(1);
  if (name === "payload.json") {
    if (!stat.size || stat.size > 65536n) process.exit(1);
  } else if (stat.size) process.exit(1);
  files[name] = stat.ino + "-" + stat.ctimeNs;
}
for (const name of fs.readdirSync(".").sort()) {
  if (name === "done" || name.startsWith("ready-") || name.startsWith("sent-")) record(name);
}
if (files["ready-1"]) record("payload.json");
if (expected && expected !== JSON.stringify(files)) process.exit(1);
if (action === "verify") {
  JSON.parse(fs.readFileSync("payload.json", "utf8"));
} else if (action) {
  fs.writeFileSync(action, "", { flag: "wx", mode: 0o600 });
  record(action);
}
console.log(JSON.stringify(files));
`;

export async function drivePush(
  selector: string, dir: string, exits: number[], send: (file: string) => Promise<number>,
  active: () => boolean, signal: AbortSignal, interval = 500, host?: PushHost,
) {
  const limits = pushes.get(selector);
  if (!limits) throw new Error("Unknown push protocol");
  if (exits.length) throw new Error("Stale push history");
  const [min, max] = limits;
  const payload = join(dir, "payload.json");
  let history: Record<string, string> = {};
  async function inspect(action?: string): Promise<Record<string, string>> {
    signal.throwIfAborted();
    const argv = [process.execPath, "-e", markerCommand, dir];
    if (action) {
      if (!host || !active()) throw new Error("Late push");
      argv.push(JSON.stringify(history), action);
    }
    const result = host ? await host.execute(argv) : await output(argv, { cwd: "/", env: {}, signal, timeout: 5000 });
    signal.throwIfAborted();
    const files = JSON.parse(result);
    if (!files.directory || (action?.startsWith("sent-") && !files[action])) throw new Error("Missing push evidence");
    return files;
  }
  while (true) {
    const files = await inspect();
    for (const [name, id] of Object.entries(history)) {
      if (files[name] !== id) throw new Error("Changed push history");
    }
    const next = exits.length + 1;
    const ready = "ready-" + next;
    for (const name of Object.keys(files)) {
      if (history[name] || name === "directory" || name === "payload.json" || name === "done") continue;
      if (name !== ready || next > max) throw new Error("Unexpected marker");
    }
    history = files;
    if (files[ready]) {
      if (!active() || files.done) throw new Error("Late push");
      if (host) {
        await host.verify();
        await inspect("verify");
        if (!active()) throw new Error("Late push");
      }
      const code = await send(payload);
      exits.push(code);
      if (code !== 0) throw new Error("Push failed");
      if (host) history = await inspect("sent-" + next);
      continue;
    }
    if (files.done) {
      if (exits.length < min) throw new Error("Incomplete push");
      return;
    }
    if (!active()) throw new Error("Missing completion marker");
    await setTimeout(interval, undefined, { signal });
  }
}
