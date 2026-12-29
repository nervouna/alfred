import { createHash } from "node:crypto";
import { lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { envSettings } from "../../agent/config.ts";
import { memoryCommands, type MemoryLocker } from "../../agent/memory-edit.ts";
import { MemoryLock, type Locked } from "../../agent/memory.ts";
import { rulesCommands } from "../../agent/rules.ts";
import { IdeaSchema, type Command, type Event, type Idea, type IdeaTrigger, type Settings } from "../../api/schema.ts";
import { startApi, type ApiEvents } from "../../api/server.ts";
import { JobHub } from "../../computers/hub.ts";
import { Versions, VERSIONS_GIT_DIR } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { ideaCommands } from "../../ideas/commands.ts";
import { IdeaStore } from "../../ideas/store.ts";
import { newRunId } from "../../runs.ts";
import { settingsCommands } from "../../settings/commands.ts";
import { SETTINGS_FILE, SettingsStore } from "../../settings/store.ts";
import { STATE_DIR, WORKSPACE_DIR, readJson, writeJson } from "../../store.ts";
import { taskCommands } from "../../tasks/commands.ts";
import { TaskStore } from "../../tasks/store.ts";
import { readIdeaList, readTaskList } from "../../workbench/data.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { createHandler } from "../../workbench/server.ts";
import { homeGateway } from "../gateway/index.ts";
import { cap, choice, policy } from "../service/profile.ts";
import { TurnHome } from "../turn/index.ts";
import { piRuntime } from "../turn/pi.ts";
import { AppFeed } from "./index.ts";

interface PairedCommands {
  directory: string;
  owner: { id: string; token: string };
  mode: "create" | "resume";
}

const routes = /^\/api\/(commands|events|settings|rules|memories|ideas|tasks(?:\/[a-z0-9]{6})?)$/;
const controls = new Set(["speechVoice", "sessionIdleHours"]);
const tier = { provider: "synthetic", sonnet: "disabled", opus: "disabled", haiku: "disabled" };

const pendingSchema = z.strictObject({
  type: z.enum(["task.create", "task.update", "idea.accept", "idea.reject", "settings.update"]),
  target: z.string().nullable(),
  cursor: z.int().nonnegative(),
  before: z.string().regex(/^[a-f0-9]{64}$/),
  pruned: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
type Pending = z.infer<typeof pendingSchema>;
type Change = Extract<Command, { type: Pending["type"] }>;
type AppendData<T extends Event["type"]> = Parameters<typeof EventLog.prototype.append<T>>[1];

class CommandLog extends EventLog {
  beforeIdeaEvent?: (idea: Idea) => void;

  override append<T extends Event["type"]>(type: T, data: AppendData<T>) {
    if (type === "idea.updated") this.beforeIdeaEvent?.(IdeaSchema.parse(data));
    return super.append<T>(type, data);
  }
}

function digest(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function matchesOverrides(settings: Settings, overrides: unknown) {
  const values = settings.overridden.map(key => [key, settings[key]]);
  return isDeepStrictEqual(overrides, Object.fromEntries(values));
}

function openSettings(events: EventLog) {
  const history = events.contiguousSnapshot();
  const last = history.readSince(0, history.lastId()).findLast(event => event.type === "settings.updated");
  const overrides = readJson(SETTINGS_FILE);
  if (last ? !matchesOverrides(last.data, overrides) : overrides !== undefined) throw new Error("Incomplete command");
  const store = new SettingsStore({
    events, models: () => ({ chat: tier, tasks: tier }),
    env: () => envSettings({ ALFRED_MEMORY_SCAN_MINUTES: "0", ALFRED_IDEAS_AT: "" }),
  });
  if (last && !isDeepStrictEqual(store.get(), last.data)) throw new Error("Incomplete command");
  return store;
}

function snapshot() {
  const tasks = readTaskList();
  const ideas = readIdeaList();
  const overrides = readJson(SETTINGS_FILE);
  return { tasks: tasks.tasks, ideas: ideas.ideas, overrides, before: digest(tasks, ideas, overrides) };
}

function matches(pending: Pending, events: Event[], settings: SettingsStore) {
  const state = snapshot();
  if (!events.length) return state.before === pending.before;
  const [first, second] = events;
  const { type, target } = pending;
  if (events.length !== (type === "idea.accept" ? 2 : 1)) return false;
  if (type === "settings.update") {
    return first?.type === "settings.updated" && isDeepStrictEqual(settings.get(), first.data) &&
      matchesOverrides(first.data, state.overrides);
  }
  function matchesIdea(changed: Idea) {
    if (changed.id !== target) return false;
    const stored = state.ideas.find(idea => idea.id === target);
    if (pending.pruned) return !stored && pending.pruned === digest(changed, state.ideas);
    return isDeepStrictEqual(changed, stored);
  }
  if (type === "idea.reject") {
    return first?.type === "idea.updated" && first.data.state === "rejected" && matchesIdea(first.data);
  }
  if (first?.type !== "task.updated") return false;
  const task = first.data;
  if (!isDeepStrictEqual(task, state.tasks.find(item => item.id === task.id))) return false;
  if (type === "task.create") return task.origin === "manual";
  if (type === "task.update") return task.id === target;
  return task.origin === "idea" && second?.type === "idea.updated" &&
    second.data.state === "accepted" && second.data.taskId === task.id && matchesIdea(second.data);
}

function commandWriter(file: string, changes: CommandLog, settings: SettingsStore) {
  function settle(pending: Pending, expected?: number) {
    const source = changes.contiguousSnapshot();
    const count = source.lastId() - pending.cursor;
    if (count < 0 || count > 2 || (expected !== undefined && count !== expected) ||
        !matches(pending, source.readSince(pending.cursor, count), settings)) throw new Error("Incomplete command");
    unlinkSync(file);
  }

  if (lstatSync(file, { throwIfNoEntry: false })) {
    const parsed = pendingSchema.safeParse(readJson(file));
    if (!parsed.success) throw new Error("Incomplete command");
    settle(parsed.data);
  }

  return (command: Change, ideas: IdeaStore) => {
    let target: string | null = null;
    if ("taskId" in command) target = command.taskId;
    if ("ideaId" in command) target = command.ideaId;
    const pending: Pending = { type: command.type, target, cursor: changes.lastId(), before: snapshot().before };
    writeFileSync(file, JSON.stringify(pending), { flag: "wx", mode: 0o600, flush: true });
    if ("ideaId" in command) {
      changes.beforeIdeaEvent = idea => {
        if (idea.id !== target || ideas.get(idea.id)) return;
        pending.pruned = digest(idea, ideas.list().map(item => IdeaSchema.parse(item)));
        writeJson(file, pending);
      };
    }
    return (count: number) => settle(pending, count);
  };
}

function scratch(directory: string) {
  const workspace = join(directory, "workspace");
  const root = lstatSync(directory);
  if (dirname(directory) !== realpathSync(tmpdir()) || realpathSync(directory) !== directory ||
      !root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0 ||
      STATE_DIR !== join(directory, "state") || WORKSPACE_DIR !== workspace || realpathSync(workspace) !== workspace) {
    throw new Error("Expected a private synthetic home");
  }
  for (const path of [STATE_DIR, join(STATE_DIR, "workbench"), join(directory, "devices")]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Expected a scratch directory");
  }
  return workspace;
}

function memoryLocker(current: () => boolean): MemoryLocker {
  const lock = new MemoryLock(join(STATE_DIR, "memory.lock"));
  return {
    async withMemoryLock<T>(job: () => T, waitMs: number): Promise<Locked<T>> {
      if (!await lock.acquire("task", waitMs)) return { locked: false };
      try {
        if (!current()) return { locked: false };
        return { locked: true, value: job() };
      } finally {
        lock.release();
      }
    },
  };
}

export async function openPairedCommands({ directory, owner: { id, token }, mode }: PairedCommands) {
  const workspace = scratch(directory);
  if (mode !== "create" && mode !== "resume") throw new Error("Expected a feed mode");
  const devices = new DeviceStore(join(directory, "devices"));
  const selected = devices.authenticate(token);
  if (!selected || selected.role || selected.id !== id) throw new Error("Expected the selected app");
  const socket = join(directory, "commands.sock");
  const hub = new JobHub();
  const home = new TurnHome({
    directory, token, policy, runCapMicros: cap,
    runtime: piRuntime(() => ({ kind: "answer", text: "Received." })),
    computer: { id: "locked", hub, unlocked: () => false },
  });
  let feed: AppFeed | undefined;
  let stopApi: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;
  function stop() {
    stopping ??= stopApi?.();
  }
  async function close() {
    stop();
    try {
      await stopping;
    } finally {
      feed?.close();
      hub.close();
      await home.close();
    }
  }
  function read<T>(job: () => T) {
    try {
      return job();
    } catch (error) {
      stop();
      throw error;
    }
  }
  function available() {
    try {
      feed?.lastId();
      return true;
    } catch {
      stop();
      return false;
    }
  }
  const current = () => !stopping && home.authorizeApp(id) && available();
  try {
    const last = home.events(0).at(-1);
    if (last && !["done", "stopped", "failed"].includes(last.kind)) throw new Error("Unfinished home turn");
    const gateway = homeGateway(home, choice);
    const changes = new CommandLog(join(directory, "changes.jsonl"));
    const cursor = new AppFeed({
      database: join(directory, "feed.sqlite"), mode, binding: { owner: id, home: "paired-turns", store: "paired-changes" },
      home: gateway.events, store: changes, onError: available,
    });
    feed = cursor;
    const events: ApiEvents = {
      lastId: () => read(() => cursor.lastId()),
      readSince: (after, limit) => read(() => cursor.readSince(after, limit)),
      subscribe: listener => read(() => cursor.subscribe(listener)),
    };
    const settings = openSettings(changes);
    const begin = commandWriter(join(directory, "incomplete-command"), changes, settings);
    const versions = new Versions({ workspace, gitDir: VERSIONS_GIT_DIR });
    await versions.init();
    if (!current()) throw new Error("App selection expired");
    const options = { events: changes, now: policy.now };
    const tasks = new TaskStore(options);
    const ideas = new IdeaStore(options);
    const runs: { taskId: string; payload?: string }[] = [];
    const generations: IdeaTrigger[] = [];
    const task = taskCommands(tasks, {
      runTask(taskId, payload) {
        if (!current() || !tasks.get(taskId)) return false;
        runs.push({ taskId, payload });
        return true;
      },
      taskBusy: taskId => runs.some(run => run.taskId === taskId),
    });
    const idea = ideaCommands(ideas, tasks, {
      now: policy.now,
      generate(trigger) {
        if (!current() || trigger !== "requested") return { ok: false, status: 503, error: "idea generation is not available" };
        if (ideas.generatingRunId()) return { ok: false, status: 409, error: "ideas are being generated" };
        const runId = newRunId(candidate => candidate === ideas.lastGeneration()?.runId);
        ideas.startGeneration(runId);
        generations.push(trigger);
        return { ok: true, body: { runId } };
      },
    });
    const settingsApi = settingsCommands(settings, { async setModel() { throw new Error("Fixed synthetic model"); } });

    let writing = Promise.resolve();
    function publish<T extends { ok: boolean }>(command: Change, change: () => T | Promise<T>) {
      const result = writing.then(async () => {
        if (!current()) throw new Error("App selection expired");
        const before = settings.get();
        const settle = begin(command, ideas);
        let reply: T;
        try {
          reply = await change();
        } finally {
          changes.beforeIdeaEvent = undefined;
        }
        let count = command.type === "idea.accept" ? 2 : 1;
        if (!reply.ok || (command.type === "settings.update" && isDeepStrictEqual(before, settings.get()))) count = 0;
        settle(count);
        cursor.lastId();
        return reply;
      });
      writing = result.then(() => {}, stop);
      return result;
    }

    stopApi = await startApi({
      socket, ...gateway, events, pageSize: 1,
      handler: { ...gateway.handler, authorizeApp: device => device === id && current() },
      tasks: {
        ...task,
        create: command => publish(command, () => task.create(command)),
        update: command => publish(command, () => task.update(command)),
      },
      ideas: {
        ...idea,
        accept: command => publish(command, () => idea.accept(command)),
        reject: command => publish(command, () => idea.reject(command)),
      },
      settings: {
        async update(command) {
          const { type: _type, reset = [], ...values } = command;
          if ([...Object.keys(values), ...reset].some(key => !controls.has(key))) {
            return { ok: false, status: 400, error: "Only the speech voice and session idle hours can change" };
          }
          return publish(command, () => settingsApi.update(command));
        },
      },
      rules: rulesCommands({ workspace, versions }),
      memory: memoryCommands(memoryLocker(current), { workspace, versions }),
      uploads: { maxBytes: 4096, publish: () => ({ status: 403, body: { error: "No uploads" } }) },
    });
    const workbench = createHandler({ workspace, devices, appDeviceId: id, apiSocket: socket });
    const handle: typeof workbench = async (req, res) => {
      if (!routes.test(req.url?.split("?")[0] ?? "")) {
        res.writeHead(404, { Connection: "close" }).end();
        return;
      }
      if (stopping) {
        res.writeHead(503, { Connection: "close" }).end();
        return;
      }
      await workbench(req, res);
    };
    return { handle, socket, close, feed: cursor, changes, tasks, ideas, settings, versions, runs, generations };
  } catch (error) {
    await close();
    throw error;
  }
}
