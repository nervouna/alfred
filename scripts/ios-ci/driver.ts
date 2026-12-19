import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { PairingSchema } from "../../src/api/schema.ts";
import { pushes, type LivePlan } from "./inventory.ts";
import { start } from "./process.ts";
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

export async function drivePush(
  selector: string, dir: string, exits: number[], send: (file: string) => Promise<number>,
  active: () => boolean, signal: AbortSignal, interval = 500,
) {
  const limits = pushes.get(selector);
  if (!limits) throw new Error("Unknown push protocol");
  const [min, max] = limits;
  const payload = join(dir, "payload.json");
  while (true) {
    signal.throwIfAborted();
    const files = readdirSync(dir);
    const ready = files.filter(name => name.startsWith("ready-"));
    if (ready.length > max || ready.some((_, i) => !ready.includes("ready-" + (i + 1)))) throw new Error("Unexpected marker");
    if (ready.length > exits.length) {
      if (!active() || files.includes("done") || ready.length !== exits.length + 1) throw new Error("Late push");
      const stat = lstatSync(payload);
      if (!stat.isFile() || !stat.size || stat.size > 65536) throw new Error("Missing payload");
      const code = await send(payload);
      exits.push(code);
      if (code !== 0) throw new Error("Push failed");
      continue;
    }
    if (files.includes("done")) {
      if (exits.length < min || !lstatSync(join(dir, "done")).isFile()) throw new Error("Incomplete push");
      return;
    }
    if (!active()) throw new Error("Missing completion marker");
    await setTimeout(interval, undefined, { signal });
  }
}
