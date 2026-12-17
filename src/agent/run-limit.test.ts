// The limit on the runs live at once across chats and the side lane, and the rules notice per write scope, on a fake
// channel and a fake agent whose turns the test holds: no model is called, nothing is sent anywhere.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import type { Message, Run } from "../api/schema.ts";
import type { Inbound, Outbound } from "../channels.ts";

process.env.TZ = "Asia/Taipei";
// store.ts and config.ts read these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-run-limit-")));
const workspace = path.join(tmp, "workspace");
Object.assign(process.env, {
  ALFRED_WORKSPACE: workspace,
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
  ALFRED_DAILY_BUDGET_USD: "5",
});

const { createAgentHandler } = await import("./handler.ts");
const { MAX_LIVE_RUNS } = await import("./config.ts");
const { EventLog } = await import("../events.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { BotStore } = await import("../bots/store.ts");

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(what: string, done: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

interface Query {
  options: Options;
  prompts: string[];
}

/** A turn that ends when the test lets it: `hold(marker)` holds every turn whose prompt contains the marker. */
function holds() {
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
  const hold = (marker: string) => {
    let open = () => {};
    const promise = new Promise<void>((resolve) => (open = resolve));
    gates.set(marker, { promise, open });
    return { release: () => open() };
  };
  /** The cost a turn whose prompt contains the marker reports, when it ends. */
  const charge = (marker: string, costUsd: number) => charges.set(marker, costUsd);
  const turn = async (prompt: string, options: Options): Promise<{ text: string; costUsd: number }> => {
    for (const [marker, gate] of gates) if (prompt.includes(marker)) await gate.promise;
    const write = writes.get([...writes.keys()].find((m) => prompt.includes(m)) ?? "");
    write?.(options);
    const costUsd = [...charges].find(([marker]) => prompt.includes(marker))?.[1] ?? 0;
    return { text: "好的", costUsd };
  };
  const charges = new Map<string, number>();
  const writes = new Map<string, (options: Options) => void>();
  return { hold, turn, writes, charge };
}

/** Stands in for the SDK's query(): answers every message of the input with one result, in a turn of its own. */
function fakeAgent(turn: (prompt: string, options: Options) => Promise<{ text: string; costUsd: number }>) {
  const queries: Query[] = [];
  const runQuery = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const options = params.options ?? {};
    const record: Query = { options, prompts: [] };
    queries.push(record);
    const outbox: object[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let failure: unknown;
    const push = (message: object) => {
      outbox.push(message);
      wake?.();
    };
    void (async () => {
      for await (const message of params.prompt) {
        const prompt = String(message.message.content);
        record.prompts.push(prompt);
        push({ type: "system", subtype: "init", session_id: "sess-1" });
        const reply = await turn(prompt, options);
        push({
          type: "result",
          subtype: "success",
          is_error: false,
          result: reply.text,
          num_turns: 1,
          total_cost_usd: reply.costUsd,
          modelUsage: {},
          session_id: "sess-1",
          user_message_uuid: message.uuid,
        });
      }
    })()
      .catch((err: unknown) => (failure = err))
      .finally(() => {
        ended = true;
        wake?.();
      });
    async function* messages() {
      for (;;) {
        const next = outbox.shift();
        if (next) {
          yield next;
          continue;
        }
        if (ended) break;
        await new Promise<void>((resolve) => (wake = resolve));
      }
      if (failure) throw failure;
    }
    return Object.assign(messages(), { stopTask: async () => {}, setModel: async () => {}, interrupt: async () => ({ still_queued: [] }) });
  }) as unknown as typeof query;
  return { runQuery, queries };
}

const bot = (id: string, name: string) => ({ id, name, description: `${name} helps`, instructions: "Help.", model: "sonnet" as const, runBudgetUsd: 2, tools: [] as string[] });

let stacks = 0;

/** A handler with Alfred's chat, the bots `tax` and `law` and a task store of its own. */
function start(stateFile?: string, dirName?: string) {
  const dir = path.join(tmp, dirName ?? `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const tasks = new TaskStore({ file: path.join(dir, "tasks.json"), events, now: () => new Date("2026-10-27T01:00:00Z") });
  const bots = new BotStore({ file: path.join(dir, "bots.json"), events: new EventLog(path.join(dir, "bots-events.jsonl")) });
  if (!bots.list().length) {
    bots.create(bot("tax", "报税助手"));
    bots.create(bot("law", "法务助手"));
    bots.create(bot("fit", "健身助手"));
  }
  const out: { texts: string[] } = { texts: [] };
  const app: Outbound = {
    channel: "app",
    async text(text) {
      out.texts.push(text);
    },
    async file() {
      return "file";
    },
  };
  const gate = holds();
  const agent = fakeAgent(gate.turn);
  const handler = createAgentHandler({ out: app, events, stateFile: stateFile ?? path.join(dir, "agent-state.json"), runQuery: agent.runQuery, tasks, bots });
  cleanups.push(() => handler.shutdown());
  const messages = (): Message[] => events.readSince(0).flatMap((e) => (e.type === "message.created" ? [e.data] : []));
  const runEvents = (id: string): Run[] => events.readSince(0).flatMap((e) => (e.type === "run.updated" && e.data.id === id ? [e.data] : []));
  const lastRuns = (): Run[] => [...new Map(events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : [])).map((r) => [r.id, r])).values()];
  const send = (text: string, more: Partial<Inbound> = {}) => handler.submit({ text, files: [], ...more });
  /** The chat run whose first message contained `marker`. */
  const chatRun = (marker: string): Run | undefined => lastRuns().find((r) => r.kind === "task" && !r.taskId && r.title.includes(marker));
  const taskRun = (taskId: string): Run | undefined => lastRuns().find((r) => r.taskId === taskId);
  const started = (marker: string): Query | undefined => agent.queries.find((q) => q.prompts.some((p) => p.includes(marker)));
  /** The texts the owner was shown in a chat (Alfred's when `botId` is left out), in order. */
  const said = (botId?: string): string[] => messages().filter((m) => m.botId === botId && m.direction === "out").map((m) => m.text);
  return { dir, events, tasks, bots, handler, agent, out, gate, messages, runEvents, lastRuns, send, chatRun, taskRun, started, said };
}
type T = ReturnType<typeof start>;

const once = { kind: "once", at: new Date("2026-10-27T01:01:00Z").toISOString() } as const;

function sideTask(t: T, marker: string, botId?: string) {
  return t.tasks.create({ ...(botId ? { botId } : {}), title: `任务${marker}`, model: "haiku", budgetUsd: 0.4, brief: `${marker} brief`, schedule: once }, "manual");
}

/** Three runs live: Alfred's chat (A1), the tax chat (T1) and a side task run (S1), all held. */
async function saturate(t: T) {
  const held = { a: t.gate.hold("A1"), t: t.gate.hold("T1"), s: t.gate.hold("S1") };
  await t.send("A1 hello");
  await t.send("T1 hello", { botId: "tax" });
  const task = sideTask(t, "S1", "tax");
  assert.equal(t.handler.runTask(task.id), true);
  await until("three queries", () => t.agent.queries.length === 3);
  assert.equal(MAX_LIVE_RUNS, 3);
  return { ...held, task };
}

test("a fourth run waits while three are live across two chats and the side lane, and starts when one ends", async () => {
  const t = start();
  const live = await saturate(t);
  const hold = t.gate.hold("L1");
  await t.send("L1 hello", { botId: "law" });
  const law = t.chatRun("L1");
  assert.ok(law);
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");
  await sleep(50);
  assert.equal(t.agent.queries.length, 3, "no fourth query while three runs are live");
  assert.equal(t.started("L1"), undefined);

  live.a.release();
  await until("the fourth run to start", () => t.started("L1") !== undefined);
  assert.equal(t.chatRun("L1")?.status, "running");
  hold.release();
  live.t.release();
  live.s.release();
  await until("everything to end", () => t.lastRuns().every((r) => r.status === "done"));
});

test("a waiting chat run is admitted before a queued task run", async () => {
  const t = start();
  const live = await saturate(t);
  const holdLaw = t.gate.hold("L1");
  await t.send("L1 hello", { botId: "law" });
  await until("the chat run to be queued", () => t.chatRun("L1")?.status === "queued");
  const second = sideTask(t, "S2");
  const hold = t.gate.hold("S2");
  assert.equal(t.handler.runTask(second.id), true);
  await sleep(50);
  assert.equal(t.started("S2"), undefined, "the lane waits for a slot");
  assert.equal(t.taskRun(second.id), undefined, "its run is not made before it has a slot");

  live.s.release();
  await until("the chat run to start", () => t.started("L1") !== undefined);
  await sleep(50);
  assert.equal(t.started("S2"), undefined, "the chat run took the slot, not the queued task run");
  assert.equal(t.agent.queries.length, 4);

  live.a.release();
  await until("the task run to start", () => t.started("S2") !== undefined);
  hold.release();
  holdLaw.release();
  live.t.release();
  await until("everything to end", () => t.lastRuns().length >= 5 && t.lastRuns().every((r) => r.status === "done"));
});

test("a waiting run's record is queued and then running, with the bot's id", async () => {
  const t = start();
  const live = await saturate(t);
  await t.send("L1 hello", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");
  const id = t.chatRun("L1")?.id ?? "";
  live.t.release();
  await until("the run to be done", () => t.runEvents(id).some((r) => r.status === "done"));
  const seen = t.runEvents(id);
  const statuses = seen.map((r) => r.status);
  assert.deepEqual(statuses.slice(0, 2), ["queued", "running"]);
  assert.equal(statuses.at(-1), "done");
  assert.ok(seen.every((r) => r.botId === "law"));
  live.a.release();
  live.s.release();
  await until("everything to end", () => t.lastRuns().every((r) => r.status === "done"));
});

test("messages sent to a waiting chat join its run as follow-ups", async () => {
  const t = start();
  const live = await saturate(t);
  await t.send("L1 first", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");
  await t.send("L1 second", { botId: "law" });
  assert.equal(t.lastRuns().filter((r) => r.botId === "law").length, 1, "no second run");
  assert.deepEqual(t.said("law"), [], "the steered message gets no reply");
  assert.equal(t.messages().find((m) => m.text === "L1 second")?.runId, t.chatRun("L1")?.id, "recorded with the run's id");
  live.a.release();
  await until("both messages to be answered", () => (t.started("L1")?.prompts.length ?? 0) === 2);
  const [first, second] = t.started("L1")?.prompts ?? [];
  assert.match(first ?? "", /L1 first/);
  assert.match(second ?? "", /L1 second/);
  live.t.release();
  live.s.release();
  await until("everything to end", () => t.lastRuns().every((r) => r.status === "done"));
});

test("run.stop on a waiting run ends it stopped and never starts it; /stop in its chat does the same", async () => {
  const t = start();
  const live = await saturate(t);
  await t.send("L1 hello", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");
  const law = t.chatRun("L1");
  assert.equal(await t.handler.stopRun(law?.id ?? ""), true);
  await until("the run to end stopped", () => t.chatRun("L1")?.status === "stopped");

  await t.send("F1 hello", { botId: "fit" });
  await until("the second run to be queued", () => t.chatRun("F1")?.status === "queued");
  await t.send("/stop", { botId: "fit" });
  await until("the second run to end stopped", () => t.chatRun("F1")?.status === "stopped");

  live.a.release();
  live.t.release();
  live.s.release();
  await until("the live runs to end", () => t.lastRuns().filter((r) => r.status === "done").length === 3);
  await sleep(50);
  assert.equal(t.started("L1"), undefined);
  assert.equal(t.started("F1"), undefined);
  assert.equal(t.agent.queries.length, 3);
});

test("a waiting run at shutdown is recorded lost and named in the owner's next message", async () => {
  const t = start();
  const live = await saturate(t);
  await t.send("L1 hello", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");
  const id = t.chatRun("L1")?.id ?? "";
  const down = t.handler.shutdown();
  live.a.release();
  live.t.release();
  live.s.release();
  await down;
  assert.equal(t.chatRun("L1")?.status, "lost");
  assert.equal(t.started("L1"), undefined);
  const stateFile = path.join(t.dir, "agent-state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, { lostRuns?: { id: string }[] }>;
  assert.ok(state.owner?.lostRuns?.some((r) => r.id === id), "named on the owner's record");

  // A later start of the same state: the owner's next message to Alfred names it.
  const next = start(stateFile, path.basename(t.dir));
  await next.send("hi");
  assert.match(next.said().join("\n"), new RegExp(`中断了 .*${id}`));
});

test("/status shows a waiting run and how many are live, and each chat lists only its own tasks and side run", async () => {
  const t = start();
  const alfredTask = t.tasks.create({ title: "Alfred的任务", model: "haiku", budgetUsd: 0.4, brief: "x", schedule: once }, "manual");
  const taxTask = t.tasks.create({ botId: "tax", title: "报税的任务", model: "haiku", budgetUsd: 0.4, brief: "x", schedule: once }, "manual");
  assert.ok(alfredTask && taxTask);
  const live = await saturate(t);
  await t.send("L1 hello", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");

  const status = async (botId?: string) => {
    const before = t.said(botId).length;
    await t.send("/status", botId ? { botId } : {});
    return t.said(botId).slice(before).join("\n");
  };
  const law = await status("law");
  assert.match(law, new RegExp(`运行：${t.chatRun("L1")?.id}，排队中，已等待 .+现有 3 个运行在进行`));
  const alfred = await status();
  assert.match(alfred, /Alfred的任务/);
  assert.doesNotMatch(alfred, /报税的任务/);
  assert.doesNotMatch(alfred, /定时任务运行/, "the side run is the tax bot's");
  const tax = await status("tax");
  assert.match(tax, /报税的任务/);
  assert.doesNotMatch(tax, /Alfred的任务/);
  assert.match(tax, /定时任务运行 .+任务S1/, "its own side run");

  live.a.release();
  live.t.release();
  live.s.release();
  await until("everything to end", () => t.lastRuns().every((r) => r.status === "done"));
});

test("the rules notice of Alfred's chat does not name a bot's ALFRED.md changed meanwhile, and a bot's names its own", async () => {
  const t = start();
  const botFile = path.join(workspace, "bots", "tax", "ALFRED.md");
  const skillFile = path.join(workspace, "skills", "limit-demo", "SKILL.md");
  const write = (file: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `written by ${path.basename(path.dirname(file))}\n`);
  };
  try {
    // Another chat changes a bot's rules while Alfred's run is live; Alfred's own run changes a skill.
    t.gate.writes.set("A1", () => {
      write(botFile);
      write(skillFile);
    });
    await t.send("A1 hello");
    await until("Alfred's run to end", () => t.chatRun("A1")?.status === "done");
    await until("the notice", () => t.said().some((text) => text.includes("limit-demo")));
    const alfred = t.said().filter((text) => text.includes("已新建") || text.includes("已更新"));
    assert.deepEqual(alfred, ["已新建 skills/limit-demo/SKILL.md"]);
    fs.rmSync(botFile);

    // A bot's run changes its own ALFRED.md and, meanwhile, a skill: only its own home's is named.
    t.gate.writes.set("T1", () => {
      write(botFile);
      write(path.join(workspace, "skills", "limit-demo", "other.md"));
    });
    await t.send("T1 hello", { botId: "tax" });
    await until("the bot's run to end", () => t.chatRun("T1")?.status === "done");
    await until("the bot's notice", () => t.said("tax").some((text) => text.includes("已新建")));
    assert.deepEqual(t.said("tax").filter((text) => text.includes("已新建") || text.includes("已更新")), ["已新建 bots/tax/ALFRED.md"]);
  } finally {
    fs.rmSync(botFile, { force: true });
    fs.rmSync(path.join(workspace, "skills", "limit-demo"), { recursive: true, force: true });
  }
});

test("a bot's run that takes the owner's day across the line warns in Alfred's chat, never the bot's, with no run id", async () => {
  const t = start();
  t.gate.charge("L1", 4.5);
  await t.send("L1 hello", { botId: "law" });
  await until("the warning", () => t.said().some((x) => x.startsWith("花费快到上限了")));
  await until("the run to end", () => t.chatRun("L1")?.status === "done");
  assert.equal(t.said("law").filter((x) => x.startsWith("花费快到上限了")).length, 0);
  const sent = t.messages().filter((m) => m.text.startsWith("花费快到上限了"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.botId, undefined);
  assert.equal(sent[0]?.runId, undefined);
  assert.match(sent[0]?.text ?? "", /今天已花 \$4\.50，每日上限 \$5\.00/);
});

test("a queued chat run whose cap is reached while it waits is not started, and the chat is told the cap", async () => {
  const t = start();
  // Alfred's run A1 spends the whole day's cap when it ends, while the law run L1 waits for its slot.
  t.gate.charge("A1", 5);
  const live = await saturate(t);
  await t.send("L1 hello", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");

  live.a.release();
  await until("the waiting run to end", () => t.chatRun("L1")?.status === "stopped");
  await sleep(50);
  assert.equal(t.started("L1"), undefined, "no query is made for the run");
  assert.equal(t.agent.queries.length, 3);
  assert.match(t.said("law").join("\n"), /今天的花费已到每日上限/);
  assert.equal(t.chatRun("L1")?.status, "stopped");
  assert.ok(t.runEvents(t.chatRun("L1")?.id ?? "").every((r) => r.status !== "done"));

  live.t.release();
  live.s.release();
  await until("the live runs to end", () => t.lastRuns().filter((r) => r.status === "done").length === 3);
});

test("a queued chat run admitted under the cap still runs", async () => {
  const t = start();
  const live = await saturate(t);
  const hold = t.gate.hold("L1");
  await t.send("L1 hello", { botId: "law" });
  await until("the run to be queued", () => t.chatRun("L1")?.status === "queued");

  live.a.release();
  await until("the run to start", () => t.started("L1") !== undefined);
  assert.equal(t.chatRun("L1")?.status, "running");
  assert.deepEqual(t.said("law").filter((text) => /花费已到/.test(text)), []);
  hold.release();
  live.t.release();
  live.s.release();
  await until("everything to end", () => t.lastRuns().every((r) => r.status === "done"));
});
