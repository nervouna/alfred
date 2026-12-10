// A local Alfred for the app in the simulator: the real agent handler on the app channel, behind the
// command API on <ALFRED_STATE_DIR>/api/alfred.sock, and the workbench on 127.0.0.1 with one paired
// device. It opens the workspace's history and the document store as `run` does, so deliveries become documents and the
// app's revisions and undos run. It prints the pairing to paste into the app, then every event as it happens: [event] for
// stored ones, [live] for message deltas and steps. Ctrl-C or SIGTERM stops everything; it exits 0.
// usage: node scripts/app-dev.ts [--port <port>] [--model <sonnet|opus|haiku>] [--repair] [--seed-documents] [--seed-ideas] [--seed-memories] [--seed-chat] [--seed-long-chat] [--seed-long-message] [--seed-draft] [--seed-bot] [--seed-watcher] [--watcher-fixture <file>] [--ideas-at <HH:MM>] [--friction-at <HH:MM>]
//   --port            the workbench's loopback port (default 8787)
//   --model           the model the owner's messages run on (default haiku)
//   --repair          revoke the simulator's device and pair a new one. A device's token is shown once and
//                     never stored, so a lost one can only be replaced.
//   --seed-documents  before Alfred starts, write two documents for the app's 文档 tab and register them: a Markdown
//                     report with three versions and an HTML report with one. A document that is already there is
//                     left alone, so a stack that is started again keeps what it has.
//   --seed-ideas      before Alfred starts, write three open ideas (one once, two recurring), one rejected idea and a last
//                     generation that added none, with a note, into ideas.json, for the app's ideas. An ideas file that
//                     already exists is left alone.
//   --seed-memories   before Alfred starts, write four long-term memories into the workspace's memory/, one of each kind
//                     with its own date, one of them with a Chinese name, for the app's memory tab. A memory that is
//                     already there is left alone.
//   --seed-chat       before Alfred starts, append 300 messages to the event log for the app's chat: they alternate between the
//                     owner and Alfred, run from one to eight lines, and are numbered #1 to #300, so the newest is easy to tell.
//                     Alfred's replies #100 to #200 carry a runId, three to a run (#102, #104 and #106 are one run, `seedrb`).
//                     Alfred's reply #50 is taller than three screens (first line "#50 Alfred 的回复", then 150 paragraphs).
//                     A log that already has a message is left alone.
//   --seed-long-chat  before Alfred starts, append 100 messages to the event log for the app's chat, alternating between the
//                     owner and Alfred and numbered #1 to #100: every fifth reply of Alfred's (#10, #20, ...) is long (30
//                     paragraphs, "#n 第 1 段" to "#n 第 30 段"), which the chat collapses; the others are one line. A log
//                     that already has a message is left alone.
//   --seed-long-message  before Alfred starts, append nine messages to the event log for the app's chat: the owner's, a short
//                     reply of Alfred's, and a long one (a paragraph "第 1 段" to "第 24 段", then "最后一行"), which the chat
//                     collapses; then the owner's message and a reply of three parts (one run: a paragraph, a sentence and a
//                     numbered list of 12 to 14 lines, then two one-line parts), and the owner's message and a reply of 11 to 13
//                     lines with no run, which the chat shows whole. A log that already has a message is left alone.
//   --seed-draft      before Alfred starts, append the owner's message and a chat run of Alfred's that stays running (`seeddr`)
//                     to the event log; once the stack is up, publish a part of the run's reply every second while it runs
//                     (message.delta on one stream, each part a numbered sentence closed by the split line), so the chat
//                     shows a reply of many parts being written without the model. A part is live and never stored, so the
//                     app sees only the parts published while it is connected. A log that has the run already is left
//                     alone; the parts are published either way.
//   --seed-bot        before Alfred starts, create the bot helper (助手, haiku, run budget $0.5, no extra tools, told to answer
//                     briefly) through the bot store, for the app's bots. A bot with that id is left alone.
//   --seed-watcher    create one of Alfred's watchers (示例价格, a `changes` watcher on /price of an example URL, every 5 minutes)
//                     through the watcher store, when Alfred has none, and, when the bot helper exists (--seed-bot), one of
//                     the helper's (助手的价格, the same rule), when it has none.
//   --watcher-fixture <file>  the watcher poller gets this file's JSON for every URL, read afresh at each check, so a stack can
//                     make a watcher hit without the network: edit the file's /price and the next check is a hit. Without it
//                     the poller fetches as `run` does.
//   --ideas-at        start the daily generation of ideas at this local time (HH:MM). Without it the stack never generates
//                     ideas on its own, so it spends nothing on them; the app's button (idea.generate) works either way and
//                     calls the model (Sonnet, at most $0.20 a generation).
//   --friction-at     start the daily reading of the conversation for friction at this local time (HH:MM). Without it the
//                     stack never reads on its own, whatever ALFRED_FRICTION_AT the shell has (Sonnet, at most $0.30 a reading).
// ALFRED_STATE_DIR and ALFRED_WORKSPACE must name scratch directories, and ALFRED_ANTHROPIC_API_KEY
// must be set. The pairing carries placeholder Access values: this workbench runs without the Access check.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import qrcode from "qrcode-terminal";

import { envSettings, isModelKey, parseFrictionAt, parseIdeasAt } from "../src/agent/config.ts";
import { memoryCommands } from "../src/agent/memory-edit.ts";
import { MEMORY_DIR, formatMemory, syncMemoryIndex } from "../src/agent/memory.ts";
import { SPLIT } from "../src/agent/reply.ts";
import { rulesCommands } from "../src/agent/rules.ts";
import { describeEvent } from "../src/api/client.ts";
import type { LiveEvent } from "../src/api/schema.ts";
import { startApi } from "../src/api/server.ts";
import { JobHub } from "../src/computers/hub.ts";
import { documentCommands } from "../src/documents/commands.ts";
import { startDocuments } from "../src/documents/startup.ts";
import { BotStore } from "../src/bots/store.ts";
import { DocumentStore, documentKind, documentTitle } from "../src/documents/store.ts";
import { VERSIONS_GIT_DIR, Versions } from "../src/documents/versions.ts";
import { type EventLog, isLiveEvent, sharedEventLog } from "../src/events.ts";
import { startArchiving } from "../src/ideas/archive.ts";
import { ideaCommands } from "../src/ideas/commands.ts";
import { startDailyFriction } from "../src/friction/schedule.ts";
import { FrictionStore } from "../src/friction/store.ts";
import { startDailyIdeas } from "../src/ideas/schedule.ts";
import { IDEAS_FILE, IdeaStore, type IdeaDraft } from "../src/ideas/store.ts";
import { describeError, log } from "../src/log.ts";
import { newRunId } from "../src/runs.ts";
import { settingsCommands } from "../src/settings/commands.ts";
import { SettingsStore } from "../src/settings/store.ts";
import { STATE_DIR, WORKSPACE_DIR } from "../src/store.ts";
import { taskCommands } from "../src/tasks/commands.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { watcherCommands } from "../src/watchers/commands.ts";
import { fetchJson } from "../src/watchers/fetch.ts";
import { startWatchers } from "../src/watchers/poller.ts";
import { WatcherStore } from "../src/watchers/store.ts";
import { DeviceStore } from "../src/workbench/devices.ts";
import { buildPairing } from "../src/workbench/pairing.ts";
import { startWorkbench } from "../src/workbench/server.ts";
import { createLocalHandler } from "./local-stack.ts";

const REQUIRED = ["ALFRED_STATE_DIR", "ALFRED_WORKSPACE", "ALFRED_ANTHROPIC_API_KEY"];
const USAGE =
  "usage: node scripts/app-dev.ts [--port <port>] [--model <sonnet|opus|haiku>] [--repair] [--seed-documents] [--seed-ideas] [--seed-memories] [--seed-chat] [--seed-long-chat] [--seed-long-message] [--seed-draft] [--seed-bot] [--seed-watcher] [--watcher-fixture <file>] [--ideas-at <HH:MM>] [--friction-at <HH:MM>]";
const DEVICE_NAME = "simulator";
/** Placeholder Access values for the pairing. Nothing checks them: the workbench runs here without the Access check. */
const ACCESS_CLIENT_ID = "app-dev.access";

interface Options {
  port: number;
  model: string;
  repair: boolean;
  seedDocuments: boolean;
  seedIdeas: boolean;
  seedMemories: boolean;
  seedChat: boolean;
  seedLongChat: boolean;
  seedLongMessage: boolean;
  seedDraft: boolean;
  seedBot: boolean;
  seedWatcher: boolean;
  /** A JSON file the watcher poller returns for every URL, read at each check, so no check touches the network. */
  watcherFixture?: string;
  /** The local time (HH:MM) of the daily generation of ideas; none means the stack never generates them on its own. */
  ideasAt?: string;
  /** The local time (HH:MM) of the daily reading for friction; none means the stack never reads on its own. */
  frictionAt?: string;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    port: 8787,
    model: "haiku",
    repair: false,
    seedDocuments: false,
    seedIdeas: false,
    seedMemories: false,
    seedChat: false,
    seedLongChat: false,
    seedLongMessage: false,
    seedDraft: false,
    seedBot: false,
    seedWatcher: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = args[i + 1];
    if (arg === "--repair") {
      options.repair = true;
    } else if (arg === "--seed-documents") {
      options.seedDocuments = true;
    } else if (arg === "--seed-ideas") {
      options.seedIdeas = true;
    } else if (arg === "--seed-memories") {
      options.seedMemories = true;
    } else if (arg === "--seed-chat") {
      options.seedChat = true;
    } else if (arg === "--seed-long-chat") {
      options.seedLongChat = true;
    } else if (arg === "--seed-long-message") {
      options.seedLongMessage = true;
    } else if (arg === "--seed-draft") {
      options.seedDraft = true;
    } else if (arg === "--seed-bot") {
      options.seedBot = true;
    } else if (arg === "--seed-watcher") {
      options.seedWatcher = true;
    } else if (arg === "--watcher-fixture" && value !== undefined) {
      options.watcherFixture = path.resolve(value);
      i++;
    } else if (arg === "--ideas-at" && value !== undefined) {
      let time: string | undefined;
      try {
        time = parseIdeasAt(value);
      } catch {
        // Reported below, in this flag's own words.
      }
      if (time === undefined) throw new Error(`--ideas-at must be a 24-hour time as HH:MM, got "${value}"`);
      options.ideasAt = time;
      i++;
    } else if (arg === "--friction-at" && value !== undefined) {
      let time: string | undefined;
      try {
        time = parseFrictionAt(value);
      } catch {
        // Reported below, in this flag's own words.
      }
      if (time === undefined) throw new Error(`--friction-at must be a 24-hour time as HH:MM, got "${value}"`);
      options.frictionAt = time;
      i++;
    } else if (arg === "--port" && value !== undefined && /^\d+$/.test(value)) {
      options.port = Number(value);
      i++;
    } else if (arg === "--model" && value !== undefined) {
      options.model = value;
      i++;
    } else {
      throw new Error(USAGE);
    }
  }
  if (!(options.port >= 1 && options.port <= 65535)) throw new Error(`--port must be 1 to 65535, got ${options.port}`);
  if (!isModelKey(options.model)) throw new Error(`--model must be sonnet, opus or haiku, got "${options.model}"`);
  return options;
}

/** The text on one line, its whitespace collapsed and cut to `max` characters with an ellipsis when it is longer. */
function shorten(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
}

/** A live event in one line: a piece of the reply as it is written, or a step as the run records it. */
function describeLive(event: LiveEvent): string {
  if (event.type === "message.delta") return `message.delta run=${event.data.runId} ${shorten(event.data.text, 60)}`;
  const { step } = event.data;
  return `run.step run=${event.data.runId} ${step.tool}${step.agent ? ` (${step.agent})` : ""} ${shorten(step.detail, 60)}`;
}

/** Pairs the simulator, or says how to pair it again when it is already paired. The pairing is one `[pairing]` line, and a QR code. */
function pairSimulator(devices: DeviceStore, server: string, repair: boolean): void {
  const paired = devices.list().filter((d) => d.name === DEVICE_NAME && !d.revokedAt);
  const existing = paired[0];
  if (existing && !repair) {
    console.log(
      `[pairing] the simulator is already paired as device ${existing.id}. Its token was shown once and is not stored; run with --repair to revoke it and pair a new one.`,
    );
    return;
  }
  for (const device of paired) devices.revokeDevice(device.id);
  const device = devices.createDevice(DEVICE_NAME);
  const settings = { server, clientId: ACCESS_CLIENT_ID, clientSecret: crypto.randomBytes(24).toString("base64url") };
  const pairing = JSON.stringify(buildPairing(settings, device));
  console.log(`[pairing] ${pairing}`);
  qrcode.generate(pairing, { small: true });
  console.log(`paired device ${device.id} (${DEVICE_NAME}); paste the [pairing] line into the app`);
}

/** The Markdown report the seed writes, in three versions: a first one, one that changes a paragraph and adds one, and one that changes a heading. */
const REPORT_PATH = "reports/weekly.md";
const REPORT_VERSIONS: [string, string, string] = [
  `# 咖啡市场周报

## 摘要

本周豆价基本持平，进口量略有下降。

## 价格

- 阿拉比卡：每磅 2.40 美元
- 罗布斯塔：每磅 1.10 美元

## 展望

预计下周价格保持稳定。
`,
  `# 咖啡市场周报

## 摘要

本周豆价小幅上涨，进口量明显下降。

## 价格

- 阿拉比卡：每磅 2.40 美元
- 罗布斯塔：每磅 1.10 美元

## 展望

预计下周价格保持稳定。

主要风险是产区天气。
`,
  `# 咖啡市场周报

## 摘要

本周豆价小幅上涨，进口量明显下降。

## 价格

- 阿拉比卡：每磅 2.40 美元
- 罗布斯塔：每磅 1.10 美元

## 下周展望

预计下周价格保持稳定。

主要风险是产区天气。
`,
];

/** The HTML report the seed writes, in one version. It loads nothing: the app's web view blocks every load. */
const PAGE_PATH = "reports/overview.html";
const PAGE_HTML = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>价格总览</title>
<style>body { font-family: -apple-system, sans-serif; margin: 24px; } .bar { background: #8b1a2b; height: 16px; margin: 6px 0; }</style>
</head>
<body>
<h1>价格总览</h1>
<p>阿拉比卡</p><div class="bar" style="width: 80%"></div>
<p>罗布斯塔</p><div class="bar" style="width: 40%"></div>
</body>
</html>
`;

/** Writes `content` to a workspace path and commits that path alone. Resolves to the version, which is the commit's id. */
async function commitFile(versions: Versions, rel: string, content: string, message: string): Promise<string> {
  const file = path.join(WORKSPACE_DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const commit = await versions.commit(message, { paths: [rel] });
  if (!commit) throw new Error(`${message}: committing ${rel} made no commit`);
  return commit.version;
}

/**
 * Writes the two seed documents, commits each version with `Versions` and registers them with `DocumentStore`, so the
 * app's 文档 tab has something to show without a model run. The report is delivered, then revised, then changed by a
 * run of its own; the page is delivered once. A document that is already registered is left as it is. The times are
 * minutes back from now, so the report is the most recently updated and the page comes after it.
 */
async function seedDocuments(): Promise<void> {
  const versions = new Versions({ workspace: WORKSPACE_DIR, gitDir: VERSIONS_GIT_DIR });
  await versions.init();
  const store = new DocumentStore();
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  if (store.byPath(REPORT_PATH)) {
    log.info(`app-dev: ${REPORT_PATH} is already a document, so it is not seeded again`);
  } else {
    const [first, second, third] = REPORT_VERSIONS;
    const delivered = await commitFile(versions, REPORT_PATH, first, "Seed the weekly report");
    store.deliver({
      path: REPORT_PATH,
      version: delivered,
      at: ago(180),
      runId: newRunId(),
      title: documentTitle(REPORT_PATH, first),
      kind: documentKind(REPORT_PATH),
    });
    const revised = await commitFile(versions, REPORT_PATH, second, "Seed the weekly report: a revision");
    store.recordVersion({ paths: [REPORT_PATH], version: revised, at: ago(120), reason: "revised", runId: newRunId() });
    const changed = await commitFile(versions, REPORT_PATH, third, "Seed the weekly report: a change");
    store.recordVersion({ paths: [REPORT_PATH], version: changed, at: ago(30), reason: "changed", runId: newRunId() });
    log.info(`app-dev: seeded ${REPORT_PATH} with 3 versions`);
  }

  if (store.byPath(PAGE_PATH)) {
    log.info(`app-dev: ${PAGE_PATH} is already a document, so it is not seeded again`);
  } else {
    const delivered = await commitFile(versions, PAGE_PATH, PAGE_HTML, "Seed the overview page");
    store.deliver({
      path: PAGE_PATH,
      version: delivered,
      at: ago(60),
      runId: newRunId(),
      title: documentTitle(PAGE_PATH, PAGE_HTML),
      kind: documentKind(PAGE_PATH),
    });
    log.info(`app-dev: seeded ${PAGE_PATH}`);
  }
}

/** The seed ideas: three open ones (a once idea and two recurring ones), then one that is rejected, which is the last. */
const SEED_IDEAS: IdeaDraft[] = [
  {
    title: "对比三家 VPS 的带宽配额",
    why: "上一份价格报告没有写带宽，你在对话里问过这件事。",
    brief: "查 Hetzner、Vultr 和 DigitalOcean 官网的带宽与流量政策，整理成一张表，附上来源链接。",
    kind: "once",
    model: "sonnet",
    estimateUsd: 0.35,
  },
  {
    title: "每周追踪 VPS 价格变化",
    why: "这周你两次问到价格，每周看一次能及时发现调价。",
    brief: "每周一看一次三家供应商的定价页，只报告和上周相比的变化。",
    kind: "recurring",
    schedule: { kind: "weekly", days: [1], time: "09:00" },
    model: "sonnet",
    estimateUsd: 0.2,
  },
  {
    title: "每天检查供应商状态页",
    why: "供应商的维护公告常在报告之后才出现，你之前因此漏掉过一次变化。",
    brief: "每天早上打开三家供应商的状态页，只报告新出现的故障或维护公告。",
    kind: "recurring",
    schedule: { kind: "daily", time: "08:00" },
    model: "haiku",
    estimateUsd: 0.1,
  },
  {
    title: "把报告译成英文",
    why: "你的报告大多是中文，英文版可能对合作方有用。",
    brief: "把 VPS 价格报告译成英文，保留表格和来源链接。",
    kind: "once",
    model: "haiku",
    estimateUsd: 0.12,
  },
];

/** What the seed's last generation says it found: nothing, which the 想法 tab shows above the list. */
const SEED_GENERATION_NOTE = "最近的对话多是在测试功能，暂时没有值得提的。";

/**
 * Writes the seed ideas through the idea store, all of one made-up generation run: the last one is rejected as "not
 * now", with a note. A later made-up generation then ended done, having added none, with a note on why. Only when
 * there is no ideas file yet, as seedDocuments leaves the documents that exist.
 */
function seedIdeas(): void {
  if (fs.existsSync(IDEAS_FILE)) {
    log.info(`app-dev: ${IDEAS_FILE} exists, so the ideas are not seeded again`);
    return;
  }
  const store = new IdeaStore();
  const added = store.add(SEED_IDEAS, newRunId());
  const declined = added.at(-1);
  if (!declined) throw new Error("the seed ideas were not added");
  store.reject(declined.id, { reason: "not-now", note: "等这周的报告定稿再说。" });
  const lastRunId = newRunId();
  store.startGeneration(lastRunId);
  store.finishGeneration(lastRunId, { status: "done", trigger: "daily", added: 0, note: SEED_GENERATION_NOTE });
  log.info(`app-dev: seeded ${added.length} ideas and a last generation that added none into ${IDEAS_FILE}`);
}

/**
 * The seed memories: one of each kind, each with its own date, the user's under a Chinese name, so its file has the shape
 * the app's create gives such a name (memory-<YYYYMMDD>-<4 characters>). The newest is the last.
 */
const SEED_MEMORIES: { file: string; name: string; description: string; type: string; updated: string; body: string }[] = [
  {
    file: "memory-20261026-4k2p.md",
    name: "住在上海，做独立开发",
    description: "主人住在上海，一个人做独立开发。",
    type: "user",
    updated: "2026-10-26",
    body: "主人住在上海，一个人做独立开发，白天写代码，晚上看报告。",
  },
  {
    file: "prefer-short-answers.md",
    name: "Short answers first",
    description: "Lead with the answer, then the reasons.",
    type: "preference",
    updated: "2026-10-27",
    body: "The owner reads replies on a phone. Give the answer in the first line, then the reasons in a few short lines.",
  },
  {
    file: "works-on-alfred.md",
    name: "Alfred project",
    description: "The owner builds Alfred, a personal agent with an iOS app.",
    type: "project",
    updated: "2026-10-28",
    body: "The owner builds Alfred: a Node backend on the Claude Agent SDK and a SwiftUI app. Reports go to the app, not to chat.",
  },
  {
    file: "do-not-guess-prices.md",
    name: "Do not guess prices",
    description: "Never quote a price that was not read from a source.",
    type: "correction",
    updated: "2026-10-29",
    body: "The owner corrected a reply that quoted a VPS price from memory. Quote a price only from a page read in this task, with its link.",
  },
];

/** Creates the seed bot `helper` through the bot store, unless a bot with that id exists. */
function seedBot(): void {
  const store = new BotStore();
  if (store.get("helper")) {
    log.info("app-dev: the bot helper exists, so it is not seeded again");
    return;
  }
  store.create({
    id: "helper",
    name: "助手",
    description: "A helper for short questions.",
    instructions: "You are a helper bot for the owner's short questions.\nAnswer briefly, in one or two sentences.",
    model: "haiku",
    runBudgetUsd: 0.5,
    tools: [],
  });
  log.info("app-dev: seeded the bot helper");
}

/** Creates one watcher for Alfred and one for the bot helper (when it exists) through the watcher store, each unless its owner has one. */
function seedWatcher(store: WatcherStore, bots: BotStore): void {
  const seeds = [
    { botId: undefined, title: "示例价格" },
    ...(bots.get("helper") ? [{ botId: "helper", title: "助手的价格" }] : []),
  ];
  for (const { botId, title } of seeds) {
    const owner = botId ?? "alfred";
    if (store.list().some((watcher) => (watcher.botId ?? "alfred") === owner)) {
      log.info(`app-dev: ${owner} has a watcher, so none is seeded for it`);
      continue;
    }
    store.create({
      ...(botId ? { botId } : {}),
      title,
      url: "https://prices.example.com/price.json",
      pointer: "/price",
      condition: { kind: "changes" },
      intervalMinutes: 5,
    });
    log.info(`app-dev: seeded a watcher on /price for ${owner}`);
  }
}

/**
 * Writes the seed memories into the workspace's memory/ and rebuilds the index. A memory that is already there is left
 * alone, so a stack that is started again keeps what it has, and what the owner changed in it.
 */
function seedMemories(): void {
  const dir = path.join(WORKSPACE_DIR, MEMORY_DIR);
  fs.mkdirSync(dir, { recursive: true });
  let written = 0;
  for (const { file, ...memory } of SEED_MEMORIES) {
    try {
      fs.writeFileSync(path.join(dir, file), formatMemory(memory), { flag: "wx" });
      written++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  syncMemoryIndex(WORKSPACE_DIR);
  log.info(`app-dev: seeded ${written} of ${SEED_MEMORIES.length} memories into ${dir}`);
}

/** How many messages the chat seed appends. */
const SEED_CHAT_MESSAGES = 300;
/** The number of the reply of Alfred's that the chat seed makes taller than three screens. */
const SEED_TALL_MESSAGE = 50;

/** Whether the log holds a message yet. */
function hasMessages(events: EventLog): boolean {
  for (let after = 0; ; ) {
    const page = events.readSince(after, 500);
    if (page.some((event) => event.type === "message.created")) return true;
    const last = page.at(-1);
    if (!last) return false;
    after = last.id;
  }
}

/** Letters a run id may end in. */
const RUN_ID_LETTERS = "abcdefghjkmnpqrstuvwxyz";

/**
 * Appends 300 messages on the app channel to the event log, so the chat has a long history to open on: the owner's and
 * Alfred's alternate, from one to eight lines each, and each starts with its number (#300 is the newest). Only when the
 * log has no message yet, as seedDocuments leaves the documents that exist.
 */
function seedChat(): void {
  const events = sharedEventLog();
  if (hasMessages(events)) {
    log.info("app-dev: the event log already has messages, so the chat is not seeded again");
    return;
  }
  const now = Date.now();
  for (let n = 1; n <= SEED_CHAT_MESSAGES; n++) {
    const direction = n % 2 === 1 ? "in" : "out";
    const lines = [`#${n} ${direction === "in" ? "我的消息" : "Alfred 的回复"}`];
    for (let line = 2; line <= 1 + ((n * 5) % 8); line++) lines.push(`第 ${line} 行，共 ${1 + ((n * 5) % 8)} 行`);
    // One reply is taller than any screen: its paragraphs are far more than three screens of text.
    if (n === SEED_TALL_MESSAGE) for (let paragraph = 1; paragraph <= 150; paragraph++) lines.push("", `第 ${paragraph} 段`);
    const at = new Date(now - (SEED_CHAT_MESSAGES - n) * 60_000).toISOString();
    // Alfred's replies #100 to #200 belong to runs of up to three replies (#102, #104 and #106 are one run), as a run's
    // messages do; no run of the seed exists as an object.
    const runId = direction === "out" && n >= 100 && n <= 200 ? `seedr${RUN_ID_LETTERS[Math.floor(n / 6) - 16]}` : undefined;
    if (!events.append("message.created", { id: `seed-${n}`, channel: "app", direction, text: lines.join("\n"), files: [], at, ...(runId ? { runId } : {}) })) {
      throw new Error(`message #${n} of the chat seed was not appended`);
    }
  }
  log.info(`app-dev: appended ${SEED_CHAT_MESSAGES} messages to the event log`);
}

/** How many messages the long chat seed appends. */
const SEED_LONG_CHAT_MESSAGES = 100;

/**
 * Appends 100 messages on the app channel, so the chat has many collapsed bubbles among short ones: the owner's and
 * Alfred's alternate, and every fifth reply of Alfred's (#10, #20, ...) is 30 paragraphs long. Only when the log has no
 * message yet.
 */
function seedLongChat(): void {
  const events = sharedEventLog();
  if (hasMessages(events)) {
    log.info("app-dev: the event log already has messages, so the long chat is not seeded again");
    return;
  }
  const now = Date.now();
  for (let n = 1; n <= SEED_LONG_CHAT_MESSAGES; n++) {
    const direction = n % 2 === 1 ? "in" : "out";
    const text =
      direction === "out" && n % 10 === 0
        ? Array.from({ length: 30 }, (_, i) => `#${n} 第 ${i + 1} 段`).join("\n\n")
        : `#${n} ${direction === "in" ? "我的消息" : "Alfred 的回复"}`;
    const at = new Date(now - (SEED_LONG_CHAT_MESSAGES - n) * 60_000).toISOString();
    if (!events.append("message.created", { id: `seed-${n}`, channel: "app", direction, text, files: [], at })) {
      throw new Error(`message #${n} of the long chat seed was not appended`);
    }
  }
  log.info(`app-dev: appended ${SEED_LONG_CHAT_MESSAGES} messages to the event log`);
}

// A run id in the contract's format (six characters of 2-9, a-h, j, k, m, n, p-z).
const SEED_LONG_RUN = "seedkp";
const SEED_PART_ONE = [
  "我查了一下，可以做，但要先确认两个前提，不然后面会白忙一场，所以先分开写。",
  "先说第一件事，步骤如下。",
  ["1. 确认账号和权限", "2. 整理一份清单", "3. 按清单逐项核对", "4. 试运行一次", "5. 再核对一遍", "6. 第一条的末行"].join("\n"),
].join("\n\n");
const SEED_NO_RUN = [
  "这是一个没有运行记录的答案，它比十行长，但还不到十五行。",
  "1. 第一项，先看现状。",
  "2. 第二项，再看差距。",
  "3. 第三项，然后定方案。",
  "4. 第四项，逐步去执行。",
  "5. 第五项，每一步都复查。",
  "6. 第六项，出了问题就回退。",
  "7. 第七项，没有运行的末行。",
].join("\n");

/**
 * Appends the owner's message, a short reply and a long reply of Alfred's, for the chat's collapsed bubble, then a reply of
 * three parts (one run: the first a paragraph, a sentence and a numbered list, 12 to 14 lines, the other two one line) and
 * an answer of 11 to 13 lines with no run, which the chat shows whole.
 */
function seedLongMessage(): void {
  const events = sharedEventLog();
  if (hasMessages(events)) {
    log.info("app-dev: the event log already has messages, so the long message is not seeded again");
    return;
  }
  const now = Date.now();
  const paragraphs = Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 段`);
  const messages: { id: string; direction: "in" | "out"; text: string; runId?: string }[] = [
    { id: "seed-long-1", direction: "in", text: "给我一份长回复" },
    { id: "seed-long-2", direction: "out", text: "短回复" },
    { id: "seed-long-3", direction: "out", text: [...paragraphs, "最后一行"].join("\n\n") },
    { id: "seed-long-4", direction: "in", text: "再来一段回复" },
    { id: "seed-long-5", direction: "out", runId: SEED_LONG_RUN, text: SEED_PART_ONE },
    { id: "seed-long-6", direction: "out", runId: SEED_LONG_RUN, text: "第二条" },
    { id: "seed-long-7", direction: "out", runId: SEED_LONG_RUN, text: "第三条" },
    { id: "seed-long-8", direction: "in", text: "再来一个答案" },
    { id: "seed-long-9", direction: "out", text: SEED_NO_RUN },
  ];
  messages.forEach((message, i) => {
    const at = new Date(now - (messages.length - i) * 60_000).toISOString();
    if (!events.append("message.created", { ...message, channel: "app", files: [], at })) {
      throw new Error(`message ${message.id} of the long message seed was not appended`);
    }
  });
  log.info("app-dev: appended the long message seed to the event log");
}

// The draft seed's run, in the contract's run id format, and the one stream all its parts go out on.
const SEED_DRAFT_RUN = "seeddr";
const SEED_DRAFT_STREAM = `${SEED_DRAFT_RUN}.0`;
/** How often the draft seed publishes a part. */
const SEED_DRAFT_EVERY_MS = 1_000;

/** Whether the log has a run.updated of the run `runId`. */
function hasRun(events: EventLog, runId: string): boolean {
  for (let after = 0; ; ) {
    const page = events.readSince(after, 500);
    if (page.some((event) => event.type === "run.updated" && event.data.id === runId)) return true;
    const last = page.at(-1);
    if (!last) return false;
    after = last.id;
  }
}

/**
 * Appends the owner's message and a chat run of Alfred's that is running, recorded as a chat run is: a task run with no
 * task. Nothing ends it, and no run file backs it, so a restarted stack does not mark it lost. Only when the log does not
 * have the run yet.
 */
function seedDraft(): void {
  const events = sharedEventLog();
  if (hasRun(events, SEED_DRAFT_RUN)) {
    log.info(`app-dev: the event log already has the run ${SEED_DRAFT_RUN}, so the draft is not seeded again`);
    return;
  }
  const at = new Date().toISOString();
  const text = "写一篇很长的回复，分成很多条";
  if (!events.append("message.created", { id: "seed-draft-1", channel: "app", direction: "in", text, files: [], at })) {
    throw new Error("the owner's message of the draft seed was not appended");
  }
  if (!events.append("run.updated", { id: SEED_DRAFT_RUN, kind: "task", title: text, status: "running", startedAt: at, costUsd: 0, files: [] })) {
    throw new Error(`the run ${SEED_DRAFT_RUN} of the draft seed was not appended`);
  }
  log.info(`app-dev: appended the owner's message and the running run ${SEED_DRAFT_RUN} to the event log`);
}

/**
 * Publishes a part of the draft seed's reply now and every SEED_DRAFT_EVERY_MS: a numbered sentence and the split line,
 * which closes it, so the app shows it as a part of its own. Returns the function that stops it.
 */
function startDraftParts(): () => void {
  const events = sharedEventLog();
  let n = 0;
  const publish = (): void => {
    n++;
    const text = `第 ${n} 条：秋天的风吹过田野，树叶一片片变黄了。\n${SPLIT}\n`;
    if (!events.publish("message.delta", { runId: SEED_DRAFT_RUN, streamId: SEED_DRAFT_STREAM, text })) {
      throw new Error(`part ${n} of the draft seed was not published`);
    }
  };
  publish();
  const timer = setInterval(() => {
    try {
      publish();
    } catch (err) {
      log.error(`app-dev: ${describeError(err)}`);
    }
  }, SEED_DRAFT_EVERY_MS);
  return () => clearInterval(timer);
}

async function main(options: Options): Promise<void> {
  const server = `http://127.0.0.1:${options.port}`;
  // Set here whatever the shell says, so the workbench forwards to this stack's command API and to no other.
  const socket = path.join(STATE_DIR, "api", "alfred.sock");
  process.env.ALFRED_API_SOCKET = socket;

  const stop = new Promise<void>((resolve) => {
    process.once("SIGINT", () => {
      log.info("SIGINT received, stopping");
      resolve();
    });
    process.once("SIGTERM", () => {
      log.info("SIGTERM received, stopping");
      resolve();
    });
  });

  // Each cleanup undoes one setup step; they run in reverse, so the workbench goes first and the handler last.
  const cleanups: (() => Promise<void> | void)[] = [];
  try {
    if (options.seedDocuments) await seedDocuments();
    if (options.seedIdeas) seedIdeas();
    if (options.seedMemories) seedMemories();
    if (options.seedChat) seedChat();
    if (options.seedLongChat) seedLongChat();
    if (options.seedLongMessage) seedLongMessage();
    if (options.seedDraft) seedDraft();
    if (options.seedBot) seedBot();
    // Wired as `run` wires them: the one history and document store (opened after the seed, so it finds the seeded
    // documents and imports nothing), the one task store behind the handler, which runs the tasks, the one idea store,
    // and the commands of both stores.
    const documents = await startDocuments();
    const tasks = new TaskStore();
    const ideas = new IdeaStore();
    const friction = new FrictionStore();
    // The one settings store. Its environment layer has the daily generation of ideas off unless --ideas-at says when: the
    // stack does not spend on ideas on its own, whatever ALFRED_IDEAS_AT the shell has. The app can still turn it on.
    const settings = new SettingsStore({ env: () => ({ ...envSettings(), ideasAt: options.ideasAt ?? null }) });
    const bots = new BotStore();
    // The one watcher store, as in `run`: the handler (the agent's proposal tool), the commands and the poller share it. The
    // fixture option only exists here: src/ has no way around the address check, so the proposal tool fetches for real.
    const watchers = new WatcherStore();
    if (options.seedWatcher) seedWatcher(watchers, bots);
    const handler = createLocalHandler({ tasks, documents, ideas, friction, settings, bots, watchers });
    cleanups.push(() => handler.shutdown());
    const fixture = options.watcherFixture;
    cleanups.push(
      startWatchers({
        store: watchers,
        bots,
        fetch: fixture ? async () => JSON.parse(fs.readFileSync(fixture, "utf-8")) as unknown : (url) => fetchJson(url),
        events: sharedEventLog(),
        workspace: WORKSPACE_DIR,
        // The same task store and handler as the API's, so a hit wakes a task as in `run`.
        tasks,
        wake: (taskId, payload) => handler.runTask(taskId, payload, "watcher"),
        busy: (taskId) => handler.taskBusy(taskId),
      }),
    );
    // Pushed before the API's cleanup, so it runs after the API closes, as archiving stops after the API in `run`.
    cleanups.push(startArchiving(ideas));
    // Read at each check, as in `run`. The app's button (idea.generate) works without a time.
    cleanups.push(startDailyIdeas({ at: () => settings.get().ideasAt, ideas, generate: (trigger) => handler.generateIdeas(trigger) }));
    // Off without --friction-at, whatever ALFRED_FRICTION_AT the shell has: the stack does not spend on readings on its own.
    cleanups.push(startDailyFriction({ at: () => options.frictionAt, read: () => handler.readFriction() }));
    // The job hub, so a runner paired with `pair --computer` can dial in; it ends after the API, as in `run`.
    const computers = new JobHub();
    cleanups.push(() => computers.close());
    // Without documents the API answers every document command 503, as in `run`.
    cleanups.push(
      await startApi({
        socket,
        handler,
        events: sharedEventLog(),
        bots,
        computers,
        settings: settingsCommands(settings, handler),
        tasks: taskCommands(tasks, handler),
        ideas: ideaCommands(ideas, tasks, { generate: (trigger) => handler.generateIdeas(trigger) }),
        watchers: watcherCommands(watchers),
        rules: rulesCommands({ workspace: WORKSPACE_DIR, versions: documents?.versions }),
        memory: memoryCommands(handler, { workspace: WORKSPACE_DIR, versions: documents?.versions }),
        ...(documents ? { documents: documentCommands(handler, documents) } : {}),
      }),
    );
    cleanups.push(
      sharedEventLog().subscribe((event) => {
        if (isLiveEvent(event)) console.log(`[live] ${describeLive(event)}`);
        else console.log(`[event] ${describeEvent({ id: event.id, type: event.type, data: JSON.stringify(event) })}`);
      }),
    );
    // Once the API is up, so the parts go out on its stream; stopped before it closes.
    if (options.seedDraft) cleanups.push(startDraftParts());
    const devices = new DeviceStore(path.join(STATE_DIR, "app"));
    cleanups.push(await startWorkbench({ workspace: WORKSPACE_DIR, tcp: { host: "127.0.0.1", port: options.port }, devices }));

    await handler.submit({ text: `/model ${options.model}`, files: [], clientId: "app-dev-model" });
    pairSimulator(devices, server, options.repair);
    log.info(`app-dev is up at ${server} with the command API on ${socket}; Ctrl-C stops it`);
    await stop;
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    log.info("app-dev stopped");
  }
}

let options: Options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(describeError(err));
  process.exit(2);
}

const missing = REQUIRED.filter((name) => !process.env[name]?.trim());
if (missing.length) {
  console.error(`app-dev needs ${missing.join(", ")} set. Point ALFRED_STATE_DIR and ALFRED_WORKSPACE at new scratch directories of your own.`);
  process.exit(1);
}

try {
  await main(options);
  process.exit(0);
} catch (err) {
  log.error(`app-dev failed: ${describeError(err)}`);
  process.exit(1);
}
