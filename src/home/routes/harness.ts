import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { Runner } from "../../../runner/core.ts";
import { EXIT_REFUSED, ProcessGroupExecutor, type Executor } from "../../../runner/executor.ts";
import type { BrowseInput } from "../../computers/browse.ts";
import type { JobHub } from "../../computers/hub.ts";

interface Resources {
  root: string;
  servers: Server[];
  hub?: JobHub;
  closeApi?: () => Promise<void>;
  runner?: Runner;
}

interface Site {
  origin: string;
  hits: number;
  available: boolean;
  respond: RequestListener;
}

const computerName = "scratch";
const botId = "alfred";

async function connect(resources: Resources, browser?: string) {
  const { root, servers } = resources;
  const workspace = join(root, "workspace");
  const workRoot = join(root, "work");
  const socket = join(root, "api.sock");
  mkdirSync(workspace);
  mkdirSync(workRoot);
  const { startApi } = await import("../../api/server.ts");
  const { ComputerAccess } = await import("../../computers/access.ts");
  const { JobHub } = await import("../../computers/hub.ts");
  const { EventLog } = await import("../../events.ts");
  const { DeviceStore } = await import("../../workbench/devices.ts");
  const { createHandler } = await import("../../workbench/server.ts");
  const { computerCalls } = await import("../../computers/calls.ts");
  const { execOperation } = await import("../../computers/exec.ts");
  const { BROWSE_LAUNCHER, browseOperation, browseRequest } = await import("../../computers/browse.ts");

  const signal = AbortSignal.timeout(90_000);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Route check timed out")), { once: true });
  });
  const until = <T>(work: Promise<T>) => Promise.race([work, expired]);

  async function listen(handler: RequestListener) {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }

  async function site(name: string) {
    const target: Site = {
      origin: "", hits: 0, available: true,
      respond: (_req, res) => res.writeHead(200, { "Content-Type": "text/plain" }).end(name),
    };
    target.origin = await listen((req, res) => {
      target.hits++;
      if (!target.available) return res.writeHead(503).end();
      target.respond(req, res);
    });
    return target;
  }

  const local = await site("local");
  const domestic = await site("domestic");
  const overseas = await site("overseas");
  const devices = new DeviceStore(join(root, "devices"));
  const device = devices.createDevice(computerName, "computer");
  const grant = { botId, computerId: device.id, computerName };
  const events = new EventLog(join(root, "events.jsonl"));
  const access = new ComputerAccess({ events });
  assert.ok(access.record({ ...grant, profile: "observe" }));
  const hub = new JobHub();
  resources.hub = hub;
  resources.closeApi = await startApi({
    socket, computers: hub, events,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
  });
  const handler = createHandler({ workspace, devices, apiSocket: socket });
  const online = Promise.withResolvers<void>();
  const server = await listen((req, res) => {
    if (req.url === "/api/runner/results") {
      res.once("finish", () => {
        if (res.statusCode === 200) online.resolve();
      });
    }
    return handler(req, res);
  });

  const approved = new Map<string, string[]>();
  function probe(...targets: Site[]) {
    const ports = targets.map((target) => new URL(target.origin).port);
    const argv = [process.execPath, join(import.meta.dirname, "probe.mjs"), ...ports];
    approved.set(JSON.stringify(argv), [...argv]);
    return argv;
  }
  const program = {
    local: probe(local), domestic: probe(domestic), overseas: probe(overseas),
    all: probe(local, domestic, overseas),
  };
  const page = (url: string, steps: BrowseInput["steps"] = []): BrowseInput => ({
    computer: computerName, url, steps, images: false, deadlineSec: 15,
  });
  const pages = {
    journey: page(domestic.origin + "/start", [{ click: { name: "Continue" } }, { click: { name: "Finish" } }]),
    fresh: page(domestic.origin + "/finish"),
    cross: page(overseas.origin + "/", [{ click: { name: "Go local" } }]),
    local: page(local.origin + "/"),
  };
  if (browser) {
    const main = join(import.meta.dirname, "../../../runner/browser/main-test.ts");
    const switches = JSON.stringify({ browser, public: [new URL(domestic.origin).host, new URL(overseas.origin).host] });
    for (const input of Object.values(pages)) {
      const request = browseRequest(input);
      approved.set(JSON.stringify([BROWSE_LAUNCHER, request]), [process.execPath, main, switches, request]);
    }
  }

  const group = new ProcessGroupExecutor({
    workRoot,
    env: { HOME: workRoot, TMPDIR: workRoot, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
  });
  let starts = 0;
  const profiles: "observe"[] = ["observe"];
  const executor: Executor = {
    enforces: profiles,
    start(spec, callbacks) {
      const argv = approved.get(JSON.stringify(spec.argv));
      if (!argv || spec.profile !== "observe" || spec.stdin !== undefined || spec.cwd !== undefined) {
        queueMicrotask(() => callbacks.exit({ code: EXIT_REFUSED, signal: null }));
        return { stop() {} };
      }
      starts++;
      return group.start({ profile: "observe", argv }, callbacks);
    },
  };
  const runner = new Runner({
    config: {
      server, workRoot, deviceId: device.id, deviceToken: device.token,
      accessClientId: "test.access", accessClientSecret: "test",
      executor: "process-group", folders: [], unenforcedProfiles: false,
      outageQueueBytes: 1024 * 1024, backoffCeilingMs: 1000,
    },
    executor, log: () => {},
  });
  resources.runner = runner;
  runner.start();
  await until(online.promise);
  assert.deepEqual(hub.connected(), [{ id: device.id, name: computerName }]);

  let denied = 0;
  function tools(id: string) {
    const options = { access, hub, botId: id, unattended: false, signal };
    const calls = computerCalls(options);
    const command = execOperation(calls, options.unattended);
    const page = browseOperation(calls);
    function text(result: Awaited<ReturnType<typeof page.handler>>) {
      if ("isError" in result && result.isError) denied++;
      assert.equal(result.content.length, 1);
      const block = result.content[0];
      assert.ok(block?.type === "text");
      return block.text;
    }
    return {
      async exec(argv: string[], options: { computer?: string; cwd?: string; signal?: AbortSignal } = {}) {
        const { signal, ...args } = options;
        const input = z.object(command.inputSchema).parse({ computer: computerName, argv, timeoutSec: 15, ...args });
        return text(await command.handler(input, { signal }));
      },
      async browse(name: keyof typeof pages) {
        const input = z.object(page.inputSchema).parse(pages[name]);
        return text(await page.handler(input, {}));
      },
    };
  }

  function records() {
    const calls = events.readSince(0).flatMap((event) => event.type === "computer.exec" ? [event.data] : []);
    for (const call of calls) {
      assert.equal(call.computerId, device.id);
      assert.equal(call.botId, botId);
      assert.equal(call.profile, "observe");
    }
    return calls;
  }
  return {
    sites: { local, domestic, overseas }, program, until, records,
    owner: tools(botId), other: tools("other"),
    disableObserve() { profiles.length = 0; },
    enableObserve() { profiles.push("observe"); },
    withdraw() { assert.ok(access.record({ ...grant, profile: "none" })); },
    counts() {
      const refused = records().filter((call) => call.exitCode === EXIT_REFUSED).length;
      return { starts, hits: [local.hits, domestic.hits, overseas.hits], denied, refused };
    },
  };
}

type Routes = Awaited<ReturnType<typeof connect>>;

export async function withRoutes(check: (routes: Routes) => Promise<void>, browser?: string) {
  const root = mkdtempSync(join(tmpdir(), "routes-"));
  const resources: Resources = { root, servers: [] };
  const original = process.env;
  process.env = {
    HOME: root, ALFRED_STATE_DIR: join(root, "state"), ALFRED_WORKSPACE: join(root, "workspace"), ALFRED_LOG: "error",
  };
  try {
    const routes = await connect(resources, browser);
    await routes.until(check(routes));
  } finally {
    try {
      await resources.runner?.stop();
      await resources.runner?.jobsEnded(5000);
      resources.hub?.close();
      for (const server of resources.servers) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await resources.closeApi?.();
    } finally {
      process.env = original;
      rmSync(root, { recursive: true, force: true });
    }
  }
}
