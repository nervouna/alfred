import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { PairingSchema } from "../../src/api/schema.ts";
import { pushes } from "./inventory.ts";
import { start } from "./process.ts";

export interface Service {
  finished: Promise<number>;
  pairing: Promise<unknown>;
  stop(): Promise<number>;
}

export function fixture(dir: string, seeds: string[], signal: AbortSignal, timeout: number): Service {
  const home = join(dir, "home");
  const state = join(dir, "state");
  const workspace = join(dir, "ws");
  for (const path of [home, state, workspace]) mkdirSync(path);
  const line = Promise.withResolvers<unknown>();
  const synthetic = Promise.withResolvers<void>();
  let marker = "";
  let buffer = "";
  let paired = false;
  const child = start([process.execPath, "scripts/app-dev.ts", "--ui-fixture", ...seeds], {
    env: { PATH: "/usr/bin:/bin", HOME: home, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace },
    cwd: process.cwd(), signal, timeout,
    error(chunk) {
      if (marker.length > 65536) return;
      marker += chunk;
      if (/^\[ui-fixture\] synthetic\r?\n/m.test(marker)) synthetic.resolve();
    },
    output(chunk) {
      if (paired) return;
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
      } catch {
        line.reject(new Error("Invalid pairing"));
      }
      buffer = "";
    },
  });
  const pairing = Promise.all([line.promise, synthetic.promise]).then(([value]) => value);
  return { ...child, pairing };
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
      JSON.parse(readFileSync(payload, "utf8"));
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
