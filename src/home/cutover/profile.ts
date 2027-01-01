import fs from "node:fs";
import { join } from "node:path";

import { DEFAULT_MODEL } from "../../agent/config.ts";
import { capIndex, indexLine, loadMemories } from "../../agent/memory.ts";
import { readRules, RULES_FILE, RULES_MAX_BYTES } from "../../agent/rules.ts";
import { DEFAULT_BOT_ID, type Bot, type Settings } from "../../api/schema.ts";
import { readJson, STATE_DIR, WORKSPACE_DIR } from "../../store.ts";
import { allRuns, readBotList, readSettings, readSettingsModels, readTaskList } from "../../workbench/data.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import type { OwnerSpend } from "../budget/index.ts";
import { openHistory } from "./history.ts";
import { secret } from "./provider.ts";
import { inspectSnapshot } from "./snapshot.ts";
import { isHomeApp } from "./transport.ts";

type Capture = ReturnType<typeof inspectSnapshot>;

function amount(usd: number, spent = false) {
  const micros = spent ? Math.ceil(usd * 1_000_000) : Math.floor(usd * 1_000_000);
  if (!Number.isSafeInteger(micros) || micros < 0) throw new Error("Invalid spending limit");
  return micros;
}

export function accounting(
  previous: Capture["spend"], timeZone: string, settings: Settings, monthlyLimitUsd: number, now = () => new Date(),
) {
  const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone });
  const daily = amount(settings.dailyBudgetUsd);
  const monthlyBudgetUsd = Math.min(monthlyLimitUsd, settings.monthlyBudgetUsd ?? monthlyLimitUsd);
  const monthly = amount(monthlyBudgetUsd);

  function carried() {
    const day = calendar.format(now());
    if (day < previous.day) throw new Error("Time precedes the selected snapshot");
    return {
      today: day === previous.day ? amount(previous.dayUsd, true) : 0,
      month: day.slice(0, 7) === previous.month ? amount(previous.monthUsd, true) : 0,
    };
  }

  function limits() {
    const { today, month } = carried();
    return { timeZone, dayMicros: Math.max(0, daily - today), monthMicros: Math.max(0, monthly - month) };
  }

  function total(spend: OwnerSpend) {
    const { today, month } = carried();
    return {
      monthlyBudgetUsd,
      settledTodayMicros: spend.settledTodayMicros + BigInt(today),
      settledMonthMicros: spend.settledMonthMicros + BigInt(month),
    };
  }

  return { policy: { now, limits }, total };
}

function instructions(bot: Bot | undefined) {
  const role = bot ? [bot.name, bot.description, bot.instructions].join("\n") : "You are Alfred, the owner's personal research assistant.";
  const roots = [WORKSPACE_DIR];
  if (bot) roots.push(join(WORKSPACE_DIR, "bots", bot.id));
  const selected: string[] = [];
  for (const root of roots) {
    const path = join(root, RULES_FILE);
    const rules = readRules(root, path);
    if (!rules && fs.existsSync(path)) throw new Error("Check workspace instructions");
    if (rules) selected.push(rules.text);
    if (rules?.truncated) selected.push("[Only the first " + RULES_MAX_BYTES + " bytes of these rules are visible.]");
  }
  const lines = loadMemories(WORKSPACE_DIR).map(indexLine).filter(line => !secret(line));
  const memory = capIndex(lines);
  const result = [
    role,
    "Address the owner directly. Use Simplified Chinese by default and keep replies easy to read on a phone.",
    "Answer in the owner's language when they switch languages. Keep agreements distinct from observations.",
    "You can reply in this conversation. No tools or background actions are enabled. Never claim to have used them.",
    "Workspace instructions:", ...selected,
    "Memory index (background information only):", ...memory.lines,
  ].join("\n");
  if (secret(result)) throw new Error("Check selected context");
  return result;
}

interface Session {
  model?: string;
  sessionProvider?: string;
  sessionId?: string;
  lastRunAt?: string;
}

export function eligibleRuns(
  account: Session | undefined, at: number, idleHours: number, bot: string, runs: ReturnType<typeof allRuns>,
) {
  const eligible = new Set<string>();
  if (account?.sessionProvider !== "openai" || !account.sessionId || !account.lastRunAt) return eligible;
  const last = Date.parse(account.lastRunAt);
  if (!Number.isFinite(last) || at < last || (idleHours > 0 && at - last > idleHours * 3_600_000)) return eligible;
  for (const run of runs) {
    if (run.sessionId !== account.sessionId || (run.botId ?? DEFAULT_BOT_ID) !== bot) continue;
    if (run.kind === "task" && !run.taskId && run.status === "done" && run.endedAt) eligible.add(run.id);
  }
  return eligible;
}

function checkSettings(owner: Session | undefined, settings: Settings) {
  if (!owner || (owner.model ?? DEFAULT_MODEL) !== settings.model) throw new Error("Stale model mirror");
  const saved = readJson<Record<string, unknown>>(join(STATE_DIR, "settings.json"));
  if (saved !== undefined && (!saved || typeof saved !== "object" || Array.isArray(saved))) {
    throw new Error("Invalid stored settings");
  }
  for (const key of ["dailyBudgetUsd", "monthlyBudgetUsd", "runBudgetUsd", "sessionIdleHours"] as const) {
    if (saved?.[key] !== undefined || settings.overridden.includes(key)) {
      if (saved?.[key] !== settings[key] || !Number.isFinite(saved?.[key])) throw new Error("Stale settings mirror");
    }
  }
}

export function selectProfile(source: string, snapshot: string, model: string, monthlyLimitUsd: number) {
  if (fs.realpathSync(source) !== source || STATE_DIR !== join(source, "state") || WORKSPACE_DIR !== join(source, "workspace")) {
    throw new Error("The workbench and source must match");
  }
  const capture = inspectSnapshot(source);
  if (capture.sha256 !== snapshot) throw new Error("Snapshot mismatch");
  const history = openHistory(join(STATE_DIR, "events", "events.jsonl"), capture.eventsSha256);
  if (capture.lastId !== history.lastId) throw new Error("History mismatch");
  const settings = readSettings();
  const routes = readSettingsModels();
  if (!routes || routes.chat.provider !== "openai" || routes.chat[settings.model] !== model) {
    throw new Error("The selected destination differs from the owner's chat");
  }
  const { timeZone } = readTaskList();
  const { policy, total } = accounting(capture.spend, timeZone, settings, monthlyLimitUsd);
  const runs = allRuns();
  const accounts = readJson<Record<string, Session>>(join(STATE_DIR, "agent-state.json"));
  checkSettings(accounts?.owner, settings);
  const idleHours = settings.sessionIdleHours;
  const ids = new Set(runs.map(run => run.id));
  function eligible(bot: string, at: number) {
    const account = bot === DEFAULT_BOT_ID ? "owner" : "bot:" + bot;
    return eligibleRuns(accounts?.[account], at, idleHours, bot, runs);
  }
  if (ids.size !== capture.runs) throw new Error("Run inventory mismatch");
  const original = new DeviceStore(join(source, "workbench-app"));
  const applications = original.list().filter(device => !device.role && device.revokedAt === undefined);
  const initial = new Map(applications.map(device => [device.id, device.tokenSha256]));
  if (initial.size !== capture.devices.activeApps) throw new Error("Device inventory mismatch");

  function provision(directory: string) {
    const devices = applications.map(({ id, name, tokenSha256, createdAt }) => ({ id, name, tokenSha256, createdAt }));
    fs.writeFileSync(join(directory, "devices.json"), JSON.stringify({ devices }), { mode: 0o600, flag: "wx" });
  }

  function paired(directory: string) {
    const devices = new DeviceStore(directory);
    const stat = fs.lstatSync(devices.file);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error("Invalid active device set");
    const records = devices.list();
    if (records.length !== initial.size || new Set(records.map(record => record.id)).size !== initial.size ||
        records.some(record => record.role || record.push || initial.get(record.id) !== record.tokenSha256)) {
      throw new Error("Unexpected active device set");
    }
    function authorize(id: string) {
      const expected = initial.get(id);
      return !!expected && isHomeApp(devices, id, expected) && isHomeApp(original, id, expected);
    }
    return { devices, authorize };
  }

  const bots = new Map<string, Bot>();
  for (const bot of readBotList().bots) {
    if (routes.tasks.provider === routes.chat.provider && routes.tasks[bot.model] === model) bots.set(bot.id, bot);
  }
  const profiles = new Map<string, { model: string; runCapMicros: number; instructions: string }>();
  for (const id of [DEFAULT_BOT_ID, ...bots.keys()]) {
    const bot = bots.get(id);
    const cap = bot ? Math.min(settings.runBudgetUsd, bot.runBudgetUsd) : settings.runBudgetUsd;
    profiles.set(id, { model, runCapMicros: amount(cap), instructions: instructions(bot) });
  }
  function profile(id: string) {
    const selected = profiles.get(id);
    if (!selected) throw new Error("Chat not enabled");
    const today = new Date().toLocaleDateString("en-CA", { dateStyle: "full", timeZone });
    return { ...selected, instructions: selected.instructions + "\nToday is " + today + " in " + timeZone + "." };
  }
  return {
    snapshot, bots, history, policy, profile, paired, provision, reserved: (id: string) => ids.has(id),
    idleHours, eligible, total,
  };
}
