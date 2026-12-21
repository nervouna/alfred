import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { PairingSchema } from "../../src/api/schema.ts";
import { pushes, type LivePlan } from "./inventory.ts";
import { CommandFailure, start } from "./process.ts";
import { liveEvidence, type PushFailure, type TestResult } from "./results.ts";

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
  uid: number;
  verify(): Promise<void>;
  execute(argv: string[]): Promise<string>;
  failed(failure: PushFailure): void;
}

function validator(script: string) {
  const imports = "import sys\nsys.dont_write_bytecode = True\nimport json, os\n";
  return ["/usr/bin/python3", "-I", "-S", "-c", imports + script];
}

export function validatorStartup() {
  return validator(`
if json.loads(b'{"ok":true}'.decode("utf8"), parse_constant=sys.exit) != {"ok": True}:
    sys.exit(1)
sys.stdout.write("ready")
`);
}

const markerCommand = `
path, inode, snapshot, action = sys.argv[1:]
directory = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
root = os.fstat(directory)
if root.st_ino != int(inode) or root.st_uid != os.getuid():
    sys.exit(1)
os.fchdir(directory)
expected = json.loads(snapshot)
for name in os.listdir():
    if name not in expected and (name == "done" or name.startswith(("ready-", "sent-"))):
        sys.exit(1)
for name, identity in expected.items():
    info = os.lstat(name)
    if f"{info.st_ino}:{info.st_ctime_ns}" != identity:
        sys.exit(1)
if action == "verify":
    fd = os.open("payload.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as payload:
        data = payload.read(65537)
        if len(data) > 65536:
            sys.exit(1)
        json.loads(data.decode("utf8"), parse_constant=sys.exit)
    print("verified")
else:
    fd = os.open(action, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    info = os.fstat(fd)
    os.close(fd)
    print(f"{info.st_ino}:{info.st_ctime_ns}")
`;

function pushFiles(dir: string, active: () => boolean, signal: AbortSignal, host?: PushHost) {
  const root = lstatSync(dir, { bigint: true });
  if (!root.isDirectory() || (host && root.uid !== BigInt(host.uid))) throw new Error("Invalid push directory");
  const history: Record<string, string> = {};

  function record(name: string) {
    const stat = lstatSync(join(dir, name), { bigint: true });
    if (!stat.isFile() || stat.uid !== root.uid || stat.nlink !== 1n) throw new Error("Invalid push file");
    if (name === "payload.json") {
      if (!stat.size || stat.size > 65536n) throw new Error("Missing payload");
    } else if (stat.size) throw new Error("Unexpected marker");
    const id = stat.ino + ":" + stat.ctimeNs;
    if (history[name] && history[name] !== id) throw new Error("Changed push history");
    history[name] = id;
  }

  function command(action: string) {
    signal.throwIfAborted();
    if (!host || !active()) throw new Error("Late push");
    const args = [dir, String(root.ino), JSON.stringify(history), action];
    return host.execute([...validator(markerCommand), ...args]);
  }

  function markers(ready?: string) {
    signal.throwIfAborted();
    const current = lstatSync(dir, { bigint: true });
    if (!current.isDirectory() || current.ino !== root.ino || current.dev !== root.dev ||
        current.uid !== root.uid || (current.mode & 0o022n)) throw new Error("Changed push directory");
    const files = readdirSync(dir);
    for (const name of Object.keys(history)) record(name);
    for (const name of files) {
      if (!name.startsWith("ready-") && !name.startsWith("sent-")) continue;
      if (!history[name] && name !== ready) throw new Error("Unexpected marker");
    }
    return files;
  }

  return { record, markers, command, history };
}

export function pushFailure(
  phase: PushFailure["phase"], started: number, error: unknown, signal: AbortSignal, running: boolean | null,
): PushFailure {
  const failure: PushFailure = { phase, cause: "invalid", running, elapsedMs: Date.now() - started };
  if (error instanceof CommandFailure) failure.exit = error.exit;
  if (error instanceof CommandFailure && error.timedOut) failure.cause = "timeout";
  else if (signal.aborted) failure.cause = "cancelled";
  else if (failure.exit !== undefined) failure.cause = "exit";
  else if (running === false) failure.cause = "test-exit";
  return failure;
}

export async function drivePush(
  selector: string, dir: string, exits: number[], send: (file: string, onTimeout: () => void) => Promise<number>,
  active: () => boolean, signal: AbortSignal, interval = 500, host?: PushHost,
) {
  let phase: PushFailure["phase"] = "markers";
  let started = Date.now();
  function begin(step: PushFailure["phase"], since = Date.now()) {
    phase = step;
    started = since;
  }
  try {
    const limits = pushes.get(selector);
    if (!limits) throw new Error("Unknown push protocol");
    if (exits.length) throw new Error("Stale push history");
    const [min, max] = limits;
    const { record, markers, command, history } = pushFiles(dir, active, signal, host);
    let waiting = started;
    while (true) {
      const next = exits.length + 1;
      const ready = "ready-" + next;
      begin("markers");
      const files = markers(next <= max ? ready : undefined);
      if (!files.includes(ready)) {
        if (files.includes("done")) {
          if (exits.length < min) throw new Error("Incomplete push");
          record("done");
          return;
        }
        begin(exits.length >= min ? "completion" : "markers", waiting);
        if (!active()) throw new Error("Missing completion marker");
        await setTimeout(interval, undefined, { signal });
        continue;
      }
      if (!active() || files.includes("done")) throw new Error("Late push");
      record(ready);
      record("payload.json");
      if (host) {
        begin("session");
        await host.verify();
        begin("payload");
        if (await command("verify") !== "verified") throw new Error("Missing verification");
        begin("markers");
        if (!active() || markers().includes("done")) throw new Error("Late push");
      }
      begin("send");
      let timedOut = false;
      const code = await send(join(dir, "payload.json"), () => { timedOut = true; });
      exits.push(code);
      if (code !== 0 || timedOut) throw new CommandFailure(code, timedOut, "Push failed");
      if (host) {
        begin("acknowledge");
        const sent = "sent-" + next;
        const id = await command(sent);
        if (!/^\d+:\d+$/.test(id)) throw new Error("Missing acknowledgement");
        history[sent] = id;
      }
      waiting = Date.now();
    }
  } catch (error) {
    host?.failed(pushFailure(phase, started, error, signal, active()));
    throw error;
  }
}
