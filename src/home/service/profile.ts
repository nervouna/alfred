import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { envSettings } from "../../agent/config.ts";
import type { ApiEvents, SettingsCommands } from "../../api/server.ts";
import type { EventLog } from "../../events.ts";
import { TASKS_FILE } from "../../runs.ts";
import { settingsCommands } from "../../settings/commands.ts";
import { SETTINGS_MIRROR_FILE, SettingsStore } from "../../settings/store.ts";
import { createSpeech, SPEECH_VOICE, SPEECH_VOICES, type SpeechResult } from "../../speech.ts";
import { writeJson } from "../../store.ts";
import { TaskStore } from "../../tasks/store.ts";
import type { Catalogs } from "../run-view/catalogs.ts";
import type { TurnHome } from "../turn/index.ts";
import { destinations } from "../turn/runtime.ts";
import { check, type Resources, type Scratch } from "./scratch.ts";

export const choice = { ...destinations[0], disclose: ["text"] } as const;
export const cap = 20_000;
const limits = { timeZone: "UTC", dayMicros: 50_000, monthMicros: 100_000 };
export const policy = {
  now: () => new Date("2026-01-02T12:00:00Z"),
  limits: () => limits,
};

const models = {
  chat: { provider: choice.provider, sonnet: choice.model, opus: choice.model, haiku: choice.model },
  tasks: { provider: "disabled", sonnet: "disabled", opus: "disabled", haiku: "disabled" },
};

export function mirrors(
  events: EventLog, transport: string, resources: Resources, verify: () => void,
  catalogs?: { selected: Catalogs; taskFile: string },
) {
  const file = join(transport, "voice.json");
  const overrides: { speechVoice?: string } = {};
  const last = events.lastId();
  if (last > (catalogs?.selected.history.length ?? 0)) {
    const [event] = events.readSince(last - 1);
    check(event?.type === "settings.updated" && event.data.speechVoice);
    const voice = event.data.speechVoice;
    if (voice !== SPEECH_VOICE) overrides.speechVoice = voice;
  }
  fs.writeFileSync(file, JSON.stringify(overrides), { flag: "wx", mode: 0o600 });
  resources.remember(file);
  const settings = new SettingsStore({
    file, events, models: () => models,
    env: () => envSettings({
      ALFRED_MAX_BUDGET_USD: String(cap / 1_000_000),
      ALFRED_DAILY_BUDGET_USD: String(limits.dayMicros / 1_000_000),
      ALFRED_MONTHLY_BUDGET_USD: String(limits.monthMicros / 1_000_000),
      ALFRED_MEMORY_SCAN_MINUTES: "0", ALFRED_IDEAS_AT: "", ALFRED_SESSION_IDLE_HOURS: "0", ALFRED_COMPACT_TOKENS: "0",
    }),
  });
  const tasks = new TaskStore({ events, file: catalogs?.taskFile ?? TASKS_FILE });
  if (!catalogs) writeJson(TASKS_FILE, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, tasks: tasks.list() });
  const commands = settingsCommands(settings, { async setModel() { throw new Error("Fixed synthetic model"); } });
  const voices: SettingsCommands = {
    async update(command) {
      const resetVoice = command.reset?.length === 1 && command.reset[0] === "speechVoice";
      if (Object.keys(command).length !== 2 || (!resetVoice && command.speechVoice === undefined)) {
        return { ok: false, status: 400, error: "Only the speech voice can change" };
      }
      check(resources.current(file));
      for (const path of [file, SETTINGS_MIRROR_FILE]) {
        check(!fs.lstatSync(path + "." + process.pid + ".tmp", { throwIfNoEntry: false }));
      }
      const before = settings.get();
      const cursor = events.lastId();
      const reply = await commands.update(command);
      if (!reply.ok) return reply;
      const changed = !isDeepStrictEqual(before, reply.settings);
      if (changed) resources.remember(file);
      verify();
      check(events.lastId() === cursor + Number(changed));
      return reply;
    },
  };
  return { stores: { settings, tasks, models, catalogs: catalogs?.selected }, voices };
}

function committedReply(home: TurnHome, events: ApiEvents, id: string) {
  const history = events.readSince(0, Number.MAX_SAFE_INTEGER);
  const index = history.findIndex(event => event.type === "message.created" && event.data.id === id);
  const message = history[index];
  if (message?.type !== "message.created" || message.data.direction !== "out") return;
  const { runId, text, at, channel, botId, error } = message.data;
  check(runId && id === "out-" + runId && channel === "app" && !botId && error === undefined);
  const terminal = history[index + 1];
  check(terminal?.type === "run.updated" && terminal.data.id === runId && terminal.data.status === "done");
  check(!terminal.data.botId && !terminal.data.error && !terminal.data.parentRunId && !terminal.data.taskId);
  const fact = home.events(0).findLast(event => event.runId === runId);
  check(fact?.kind === "done" && fact.text === text && fact.at === at);
  home.bindDestination(runId, choice);
  return message;
}

interface Playback {
  verify(): void;
  output?: string;
}

export function recordedSpeech(
  home: TurnHome, events: ApiEvents, settings: SettingsStore, changes: EventLog,
  transport: string, resources: Resources, witness: NonNullable<Scratch["speech"]>,
) {
  const dir = join(transport, "speech");
  fs.mkdirSync(dir, { mode: 0o700 });
  resources.remember(dir);
  const active = new AsyncLocalStorage<Playback>();
  const pending = new Set<Promise<SpeechResult>>();
  let attempts = 0;
  const voice = () => settings.get().speechVoice;
  const speak = createSpeech({
    events, voice, dir, bin: dir,
    async run(bin, args, { timeoutMs }) {
      const playback = active.getStore();
      const part = args[6];
      const suffix = "." + process.pid + ".part";
      check(playback && bin === dir && part && dirname(part) === dir && part.endsWith(suffix));
      const attempt = ++attempts;
      try {
        const ok = await witness.record({ bin, args: args.slice(), timeoutMs });
        playback.verify();
        if (ok !== true) return { exitCode: 7, stdout: "", stderr: "" };
        const file = part.slice(0, -suffix.length);
        resources.stageRecording(part, file, Buffer.from([0, attempt, 255]));
        playback.output = file;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      } catch {
        return { exitCode: 7, stdout: "", stderr: "" };
      }
    },
  });

  async function read(id: string): Promise<SpeechResult> {
    let published: string | undefined;
    try {
      const message = committedReply(home, events, id);
      if (!message) return { status: 404, error: "There is no such reply." };
      const selected = voice();
      const revision = changes.lastId();
      check(SPEECH_VOICES.some(item => item.id === selected));
      resources.checkCache(dir);
      const playback: Playback = {
        verify() {
          check(isDeepStrictEqual(message, committedReply(home, events, id)));
          check(voice() === selected && changes.lastId() === revision);
          resources.checkCache(dir);
        },
      };
      const result = active.run(playback, () => speak(id));
      if (witness.observe) {
        void Promise.resolve().then(() => witness.observe?.(id)).catch(() => undefined);
      }
      const reply = await result;
      if (playback.output) {
        resources.checkCacheFile(playback.output);
        published = playback.output;
        check(reply.status === 200);
      }
      playback.verify();
      return reply;
    } catch {
      if (published) resources.discard(published);
      return { status: 503, error: "Speech is not available." };
    }
  }

  return {
    async speech(id: string) {
      const request = Promise.resolve().then(() => read(id));
      pending.add(request);
      try {
        return await request;
      } finally {
        pending.delete(request);
      }
    },
    drain: () => Promise.allSettled(pending),
  };
}
