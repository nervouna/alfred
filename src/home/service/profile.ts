import fs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { envSettings } from "../../agent/config.ts";
import type { SettingsCommands } from "../../api/server.ts";
import type { EventLog } from "../../events.ts";
import { TASKS_FILE } from "../../runs.ts";
import { settingsCommands } from "../../settings/commands.ts";
import { SETTINGS_MIRROR_FILE, SettingsStore } from "../../settings/store.ts";
import { SPEECH_VOICE } from "../../speech.ts";
import { writeJson } from "../../store.ts";
import { TaskStore } from "../../tasks/store.ts";
import { destinations } from "../turn/runtime.ts";
import { check, type Resources } from "./scratch.ts";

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

export function mirrors(events: EventLog, transport: string, resources: Resources, verify: () => void) {
  const file = join(transport, "voice.json");
  const overrides: { speechVoice?: string } = {};
  const last = events.lastId();
  if (last) {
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
  const tasks = new TaskStore({ events, file: TASKS_FILE });
  writeJson(TASKS_FILE, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, tasks: tasks.list() });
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
  return { stores: { settings, tasks, models }, voices };
}
