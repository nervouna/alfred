import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";

import { envSettings } from "../../agent/config.ts";
import { startApi } from "../../api/server.ts";
import { JobHub } from "../../computers/hub.ts";
import { EventLog } from "../../events.ts";
import { TASKS_FILE } from "../../runs.ts";
import { SettingsStore } from "../../settings/store.ts";
import { writeJson } from "../../store.ts";
import { TaskStore } from "../../tasks/store.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { createHandler } from "../../workbench/server.ts";
import { openHomeWithSpend } from "../budget/settings.ts";
import { AppFeed } from "../feed/index.ts";
import { homeGateway } from "../gateway/index.ts";
import type { Occurrence } from "../initiative/index.ts";
import type { ModelRequest } from "../models/index.ts";
import type { PairedAskHost } from "../turn/asked.ts";
import type { DirectHost } from "../turn/direct.ts";
import { alpha, policy } from "../turn/fixtures.ts";
import { piRuntime } from "../turn/pi.ts";
import type { LocalScript } from "../turn/runtime.ts";
import type { openAppRunView } from "./index.ts";

const identity = { owner: "owner", bot: "alfred" };
const model = { provider: "route", model: "haiku" };
const tier = { provider: "local", sonnet: "A", opus: "B", haiku: "C" };
export const models = { chat: tier, tasks: tier };

interface Options {
  directory: string;
  phone: { id: string; token: string };
  computer: string;
  clock: { at: number };
  paired?: { direct: DirectHost; confirm: boolean };
  ask?: { host: PairedAskHost; script: LocalScript };
}

export function open({ directory, phone, computer, clock, paired, ask }: Options, mode: "create" | "resume") {
  const now = () => new Date(clock.at);
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const hub = new JobHub();
  const store = new EventLog(join(directory, "changes.jsonl"));
  const tasks = new TaskStore({ events: store, file: join(directory, "tasks.json"), now });
  const grants = new Map<string, Occurrence>();
  const adapter = {
    ...model, boundMicros: 40,
    async invoke(request: ModelRequest, attempt: string) {
      calls.push(attempt);
      if (request.facts[0]?.ref.startsWith("task.")) return { result: { kind: "quiet", note: "No change." }, micros: 20 };
      return { result: { kind: "message", text: "A shorter route." }, micros: 30 };
    },
  };
  const runtime = piRuntime(ask?.script ?? (async () => {
    calls.push("chat");
    if (mode === "resume") throw new Error("Missing receipt");
    started.resolve();
    if (paired?.confirm) return { kind: "write", input: { computer, path: "notes/route.md", content: "PRIVATE-note" } };
    await release.promise;
    return { kind: "answer", text: "Chat complete." };
  }));
  const { home, readHomeSpend } = openHomeWithSpend({
    directory, token: phone.token, policy: { ...policy, now }, runtime, runCapMicros: 20_000,
    direct: paired?.direct,
    computer: { id: computer, hub, unlocked: () => paired?.confirm === true },
    initiative: {
      tasks, taskEvents: store, adapter, grant: id => grants.get(id),
      choice: id => grants.has(id) ? { ...model, disclose: ["project"] } : undefined,
    },
  });
  const gateway = ask
    ? homeGateway(home, { ...alpha, disclose: ["text", "tool"] }, undefined, { pairedAsk: ask.host, askHistory: true })
    : homeGateway(home, alpha, undefined, paired && { direct: true });
  const initiative = home.initiative!;
  const errors: Error[] = [];
  const feed = new AppFeed({
    database: join(directory, "feed.sqlite"), mode, home: gateway.events, store, initiative,
    binding: { ...identity, home: "chat", store: "changes", initiative: "side" },
    onError: error => { errors.push(error); },
  });
  function approve(source: "wake" | "task", id: string) {
    const occurrence: Occurrence = {
      ...identity, ...model, actor: "main", source, id, grantId: "PRIVATE-" + id + "-" + clock.at,
      scheduledAt: clock.at, expiresAt: clock.at + 1000, maxMicros: 40, instruction: "Check route.",
      ...(source === "task" && { taskEventId: store.lastId() }),
    };
    grants.set(occurrence.grantId, occurrence);
    return initiative.queue(occurrence);
  }

  const socket = join(directory, "api.sock");
  const handle = createHandler({
    workspace: join(directory, "workspace"), devices: new DeviceStore(join(directory, "devices")),
    apiSocket: socket, appDeviceId: phone.id, readHomeSpend,
  });
  const server = createServer();
  let closeApi: (() => Promise<void>) | undefined;
  let opening: ReturnType<typeof start> | undefined;
  let closing: Promise<void> | undefined;

  function mirrorTasks() {
    writeJson(TASKS_FILE, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, tasks: tasks.list() });
  }

  async function start(view: Awaited<ReturnType<typeof openAppRunView>>) {
    const settings = new SettingsStore({
      file: join(directory, "overrides.json"), events: store,
      env: () => envSettings({ ALFRED_IDEAS_AT: "" }), models: () => models,
    });
    mirrorTasks();
    const stores = { settings, tasks, models };
    assert.ok(view.bindStores(stores));
    assert.throws(() => view.bindStores(stores));
    closeApi = await startApi({ socket, ...gateway, events: feed, pageSize: 1 });
    assert.ok(!closing);
    server.on("request", (req, res) => {
      if ((paired || ask) && (view.error || !view.refresh())) {
        res.writeHead(503, { "Content-Type": "application/json" }).end("{}");
        return;
      }
      void handle(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: AbortSignal.timeout(5000) });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return { url: "http://127.0.0.1:" + address.port + "/api/", settings };
  }

  function serve(view: Awaited<ReturnType<typeof openAppRunView>>) {
    assert.ok(!opening && !closing);
    opening = start(view);
    return opening;
  }

  async function stopServer() {
    if (!server.listening) return;
    const stopped = once(server, "close");
    server.close();
    server.closeAllConnections();
    await stopped;
  }

  async function stop() {
    release.resolve();
    try {
      await opening;
    } finally {
      try {
        await Promise.all([stopServer(), closeApi?.()]);
      } finally {
        feed.close();
        hub.close();
        await home.close();
      }
    }
    assert.deepEqual(errors, []);
  }

  function close() {
    closing ??= stop();
    return closing;
  }

  return { feed, store, gateway, tasks, initiative, approve, home, calls, started, release, mirrorTasks, serve, close };
}
