// The agent's task tools on a temp task store and a fake owner: no model is called. A question the tools ask is
// answered by a script, and a tool is called the way the SDK calls it, with its input and an `extra` argument.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { z } from "zod";

import type { Question, Task } from "../api/schema.ts";
import type { BotInput } from "../bots/store.ts";
import type { QuestionOutcome } from "./questions.ts";

// Schedules are local times: pin the zone before any date is made, so the result does not depend on the machine.
process.env.TZ = "Asia/Taipei";
// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-task-tools-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { TASK_TOOL_NAMES, describeSchedule, taskToolDefinitions } = await import("./task-tools.ts");
const { escapeMarkdown } = await import("./literal-text.ts");

/** A card's text is escaped for the app's Markdown (literal-text.ts): what a test looks for in it is escaped the same way. */
const shown = (text: string) => escapeMarkdown(text);
const { EventLog } = await import("../events.ts");
const { TaskStore } = await import("../tasks/store.ts");
const { BotStore } = await import("../bots/store.ts");

const TAX: BotInput = {
  id: "tax",
  name: "报税助手",
  description: "Helps the owner with tax filing",
  instructions: "Answer only about tax.",
  model: "haiku",
  runBudgetUsd: 0.5,
  tools: [],
};

// Tuesday 09:00 in Taipei.
const T0 = new Date("2026-10-27T01:00:00Z");
let clock = T0;
let stacks = 0;

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
}

/** What the fake owner does with the next question: taps an option, writes text, or the question is cancelled. */
type Answer = { tap: string } | { write: string } | "cancel";

/** A temp store, a log, and the task tools with an owner who answers the questions in `answers`, in order. The bot store holds one bot, `tax`. */
function setup(...answers: Answer[]) {
  return stack(answers, true);
}

/** As `setup`, but the tools have no bot store. */
function setupWithoutBots(...answers: Answer[]) {
  return stack(answers, false);
}

function stack(answers: Answer[], withBots: boolean) {
  clock = T0;
  const dir = path.join(tmp, `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const store = new TaskStore({ file: path.join(dir, "tasks.json"), events, now: () => clock });
  const bots = withBots ? new BotStore({ file: path.join(dir, "bots.json"), events, now: () => clock }) : undefined;
  bots?.create(TAX);
  const asked: Question[] = [];
  const script = [...answers];
  const tools = taskToolDefinitions(store, async (questions): Promise<QuestionOutcome> => {
    assert.equal(questions.length, 1, "one question at a time");
    const question = questions[0];
    assert.ok(question);
    asked.push(question);
    const answer = script.shift();
    assert.ok(answer, `an unexpected question: ${question.question}`);
    if (answer === "cancel") return { cancelled: true };
    return { answers: { [question.question]: "tap" in answer ? answer.tap : answer.write }, via: "tap" in answer ? "tap" : "typed" };
  }, undefined, bots);
  /** Calls a tool the way the SDK does, with its input checked against the tool's own schema first. */
  const call = async (name: string, input: Record<string, unknown>, extra: unknown = {}) => {
    const def = tools.find((t) => t.name === name);
    assert.ok(def, name);
    const parsed = z.object(def.inputSchema).parse(input);
    return (await def.handler(parsed as never, extra)) as Result;
  };
  const events_ = () => events.readSince(0).flatMap((e) => (e.type === "task.updated" ? [e.data] : []));
  return { store, bots, tools, asked, call, taskEvents: events_, remaining: () => script.length };
}

/** The task tools with a bot store holding exactly `bots`, for the description tests (no question is asked in them). */
function stackWith(bots: BotInput[]) {
  const dir = path.join(tmp, `stack-${stacks++}`);
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const store = new TaskStore({ file: path.join(dir, "tasks.json"), events, now: () => clock });
  const botStore = new BotStore({ file: path.join(dir, "bots.json"), events, now: () => clock });
  for (const bot of bots) botStore.create(bot);
  return { tools: taskToolDefinitions(store, async () => ({ cancelled: true }), undefined, botStore) };
}

const textOf = (result: Result) => result.content.map((c) => c.text).join("\n");

const daily = { kind: "daily", time: "08:00" } as const;
const briefing = { title: "每日 AI 简报", brief: "Summarize the day's AI news in five bullets.", schedule: daily, model: "haiku", budgetUsd: 0.5 } as const;

/** A task made by the owner in the app, as the tools find it. */
function existing(s: ReturnType<typeof setup>, extra: Partial<Parameters<typeof s.store.create>[0]> = {}): Task {
  return s.store.create({ title: "每日 AI 简报", brief: "Summarize the day's AI news.", schedule: daily, ...extra }, "manual");
}

test("the name list says which tools there are, as the agent's server names them", () => {
  const s = setup();
  assert.deepEqual(TASK_TOOL_NAMES, ["mcp__alfred__task_list", "mcp__alfred__task_create", "mcp__alfred__task_update"]);
  assert.deepEqual(
    s.tools.map((t) => `mcp__alfred__${t.name}`),
    TASK_TOOL_NAMES,
  );
});

test("the descriptions say what a task's run can do, and what its cap covers", () => {
  const defs = setup().tools;
  const create = defs.find((def) => def.name === "task_create");
  const update = defs.find((def) => def.name === "task_update");
  assert.match(create?.description ?? "", /a bot's too, can end without sending anything \(end_quietly\).*can read memory\/ but not change it/);
  for (const def of [create, update]) {
    assert.match((def?.inputSchema as Record<string, z.ZodType>)["budgetUsd"]?.description ?? "", /covers the model's cost only.*external service/);
  }
});

test("task_create's description ends with one line per bot (id, name, description) and the choice rule, when there are bots", () => {
  const create = setup().tools.find((def) => def.name === "task_create");
  const description = create?.description ?? "";
  assert.match(description, /\n- tax "报税助手": Helps the owner with tax filing\n/);
  assert.ok(description.endsWith("Say which bot you proposed and why, in one clause, when you reply."), description);
  assert.ok(description.indexOf('- tax "报税助手"') < description.indexOf("otherwise it is Alfred's own"), description);
  assert.match(description, /give the task to the bot whose description fits the brief, or whose tools or computers the work needs and Alfred lacks; otherwise it is Alfred's own/);
  assert.match(description, /If the owner names who runs it, that wins/);
  assert.match(description, /Say which bot you proposed and why, in one clause/);
  assert.doesNotMatch(description, /bot_list/);
});

test("task_create's description cuts a bot's description to 120 characters", () => {
  const long = "a".repeat(150);
  const s = stackWith([{ ...TAX, id: "long", name: "长", description: long }]);
  const description = s.tools.find((def) => def.name === "task_create")?.description ?? "";
  assert.match(description, /- long "长": a{120}…\n/);
  assert.doesNotMatch(description, /a{121}/);
});

test("task_create's description has no bot lines and no choice rule when the owner has no bots", () => {
  for (const s of [setupWithoutBots(), stackWith([])]) {
    const description = s.tools.find((def) => def.name === "task_create")?.description ?? "";
    assert.doesNotMatch(description, /\n- /);
    assert.doesNotMatch(description, /otherwise it is Alfred's own/);
    assert.doesNotMatch(description, /bot_list/);
  }
});

test("task_create asks once, with one single-select question the owner can confirm or refuse, and creates on 确认 with the origin chat", async () => {
  const s = setup({ tap: "确认" });
  const result = await s.call("task_create", briefing);

  assert.equal(s.asked.length, 1);
  const [question] = s.asked;
  assert.equal(question?.header, "新任务");
  assert.equal(question?.multiSelect, false);
  assert.deepEqual(
    question?.options.map((o) => o.label),
    ["确认", "不要"],
  );
  const text = question?.question ?? "";
  assert.ok(text.includes("每日 AI 简报"), "the title");
  assert.ok(text.includes(shown("每天 08:00（Asia/Taipei）")), "the schedule in words, with the zone");
  assert.ok(text.includes("haiku"), "the model");
  assert.ok(text.includes(shown("$0.50")), "the per-run cap");
  assert.ok(text.includes(shown("Summarize the day's AI news in five bullets.")), "the brief");

  const [task] = s.store.list();
  assert.equal(s.store.list().length, 1);
  assert.deepEqual([task?.origin, task?.title, task?.schedule, task?.model, task?.budgetUsd, task?.status], ["chat", "每日 AI 简报", daily, "haiku", 0.5, "active"]);
  assert.equal(task?.nextRunAt, "2026-10-28T00:00:00.000Z", "08:00 in Taipei, tomorrow");
  assert.equal(result.isError, undefined);
  const line = textOf(result);
  assert.ok(line.includes(task?.id ?? "-") && line.includes("每日 AI 简报"), line);
  assert.ok(line.includes("2026-10-28 08:00"), "the next run, in the owner's zone");
  assert.match(line, /The owner confirmed it, so it is active\./, "so the agent does not ask the owner to confirm again");
  assert.ok(!line.includes("\n"), "one line");
  assert.deepEqual(
    s.taskEvents().map((t) => [t.id, t.origin]),
    [[task?.id, "chat"]],
    "the store announced it as chat's",
  );
});

test("a task without a model or a cap is asked about with the defaults, and created with them", async () => {
  const s = setup({ tap: "确认" });
  await s.call("task_create", { title: "周报", brief: "Weekly note.", schedule: { kind: "weekly", days: [1, 3], time: "09:30" } });
  const text = s.asked[0]?.question ?? "";
  assert.ok(text.includes(shown("每周一、三 09:30（Asia/Taipei）")), text);
  assert.ok(text.includes("haiku") && text.includes(shown("$2.00")), text);
  const [task] = s.store.list();
  assert.deepEqual([task?.model, task?.budgetUsd], ["haiku", 2]);
});

test("task_create creates nothing on 不要, on free text or on a cancel, and says so in one line", async () => {
  const s = setup({ tap: "不要" }, { write: "先别建，改成每周" }, "cancel");

  const declined = await s.call("task_create", briefing);
  assert.equal(s.store.list().length, 0);
  assert.match(textOf(declined), /declined/);
  assert.ok(!textOf(declined).includes("\n"));

  const written = await s.call("task_create", briefing);
  assert.equal(s.store.list().length, 0);
  assert.ok(textOf(written).includes("先别建，改成每周"), "the owner's words come back to the agent");
  assert.match(textOf(written), /no task was created/i);

  const cancelled = await s.call("task_create", briefing);
  assert.equal(s.store.list().length, 0);
  assert.equal(cancelled.isError, true);
  assert.match(textOf(cancelled), /cancelled/);

  assert.equal(s.asked.length, 3);
  assert.deepEqual(s.taskEvents(), [], "nothing was announced");
  assert.equal(s.remaining(), 0);
});

test("a free-text answer is not a confirmation, however much it sounds like one", async () => {
  const s = setup({ write: "好的" }, { write: "确认。" }, { write: "确认" });
  const results = [await s.call("task_create", briefing), await s.call("task_create", briefing), await s.call("task_create", briefing)];
  assert.equal(s.store.list().length, 0);
  assert.deepEqual(s.taskEvents(), [], "nothing was announced");
  assert.ok(textOf(results[2] as Result).includes(JSON.stringify("确认")), "the exact word comes back as what the owner wrote");
  assert.match(textOf(results[2] as Result), /did not tap/);
});

test("typing exactly 确认 changes no task either, while a tap on it still does", async () => {
  const s = setup({ write: "确认" }, { tap: "确认" });
  const task = existing(s);
  await s.call("task_update", { taskId: task.id, model: "opus" });
  assert.equal(s.store.get(task.id)?.model, task.model);
  await s.call("task_update", { taskId: task.id, model: "opus" });
  assert.equal(s.store.get(task.id)?.model, "opus");
});

test("the question shows a long brief in full: a new task's brief, and the new brief of a change", async () => {
  const s = setup({ tap: "不要" }, { tap: "不要" });
  const brief = `${"调研".repeat(200)}ENDMARK`;
  assert.equal([...brief].length, 407);
  await s.call("task_create", { ...briefing, brief });
  await s.call("task_update", { taskId: existing(s).id, brief });

  const [created, changed] = s.asked.map((q) => q.question);
  assert.ok(created?.includes(`简报：${brief}`), "a new task's brief, all 407 characters");
  assert.ok(changed?.includes(`→ ${brief}`), "a change's new brief, all 407 characters");
});

test("a one-time task in the past is refused after the tap, in one line, and nothing is created", async () => {
  const s = setup({ tap: "确认" });
  const result = await s.call("task_create", { ...briefing, schedule: { kind: "once", at: "2026-10-27T00:00:00Z" } });
  assert.equal(s.store.list().length, 0);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /already passed/);
  assert.ok(!textOf(result).includes("\n"));
  assert.deepEqual(s.taskEvents(), []);
});

test("a one-time task asks with its time in the owner's zone", async () => {
  const s = setup({ tap: "确认" });
  await s.call("task_create", { ...briefing, schedule: { kind: "once", at: "2026-10-28T06:30:00Z" } });
  assert.ok((s.asked[0]?.question ?? "").includes(shown("仅一次，2026-10-28 14:30（Asia/Taipei）")), s.asked[0]?.question);
  assert.equal(s.store.list()[0]?.status, "active");
});

test("an interval is asked about in hours", async () => {
  const s = setup({ tap: "确认" }, { tap: "确认" });
  await s.call("task_create", { ...briefing, schedule: { kind: "interval", hours: 6 } });
  await s.call("task_create", { ...briefing, schedule: { kind: "interval", hours: 1 } });
  assert.ok((s.asked[0]?.question ?? "").includes("每 6 小时"));
  assert.ok((s.asked[1]?.question ?? "").includes("每小时"));
});

test("the tools take the contract's field rules: a bad time, weekday, model or cap is refused before the tool runs", async () => {
  const s = setup();
  const bad: [string, Record<string, unknown>][] = [
    ["task_create", { ...briefing, schedule: { kind: "daily", time: "25:00" } }],
    ["task_create", { ...briefing, schedule: { kind: "weekly", days: [3, 1], time: "09:00" } }],
    ["task_create", { ...briefing, schedule: { kind: "interval", hours: 500 } }],
    ["task_create", { ...briefing, schedule: { kind: "once", at: "2026-10-28T08:00:00+08:00" } }],
    ["task_create", { ...briefing, model: "gpt" }],
    ["task_create", { ...briefing, budgetUsd: 50 }],
    ["task_create", { ...briefing, title: " " }],
    ["task_create", { ...briefing, brief: "" }],
    ["task_update", { taskId: "abc", status: "gone" }],
    ["task_update", { taskId: "x", status: "paused" }],
  ];
  for (const [name, input] of bad) {
    await assert.rejects(s.call(name, input), `${name} ${JSON.stringify(input)}`);
  }
  assert.equal(s.asked.length, 0);
});

test("task_update pauses and ends a task at once, without asking, and a paused task has no next run", async () => {
  const s = setup();
  const task = existing(s);
  assert.equal(task.status, "active");

  const paused = await s.call("task_update", { taskId: task.id, status: "paused" });
  assert.equal(s.asked.length, 0);
  assert.equal(s.store.get(task.id)?.status, "paused");
  assert.equal(s.store.get(task.id)?.nextRunAt, undefined);
  assert.equal(paused.isError, undefined);
  assert.ok(textOf(paused).includes(task.id) && /paused/.test(textOf(paused)), textOf(paused));
  assert.ok(!textOf(paused).includes("\n"));

  const ended = await s.call("task_update", { taskId: task.id, status: "done" });
  assert.equal(s.asked.length, 0);
  assert.equal(s.store.get(task.id)?.status, "done");
  assert.match(textOf(ended), /done/);
});

test("task_update asks before a change of brief, schedule, model or cap, and shows only what changes, old to new", async () => {
  const s = setup({ tap: "确认" }, { tap: "确认" }, { tap: "确认" }, { tap: "确认" });
  const task = existing(s, { model: "haiku", budgetUsd: 1 });

  await s.call("task_update", { taskId: task.id, schedule: { kind: "daily", time: "09:30" } });
  await s.call("task_update", { taskId: task.id, brief: "Summarize the day's AI news, with links." });
  await s.call("task_update", { taskId: task.id, model: "sonnet" });
  await s.call("task_update", { taskId: task.id, budgetUsd: 3 });

  assert.equal(s.asked.length, 4);
  assert.ok(s.asked.every((q) => q.header === "改任务" && !q.multiSelect && q.options.map((o) => o.label).join() === "确认,不要"));
  const [schedule, brief, model, cap] = s.asked.map((q) => q.question);
  assert.ok(schedule?.includes(shown("每天 08:00 → 每天 09:30（Asia/Taipei）")), schedule);
  assert.ok(schedule?.includes("每日 AI 简报"), "which task");
  assert.ok(!schedule?.includes("模型") && !schedule?.includes("简报："), "only the changed field");
  assert.ok(brief?.includes(shown("Summarize the day's AI news. → Summarize the day's AI news, with links.")), brief);
  assert.ok(model?.includes("模型：haiku → sonnet"), model);
  assert.ok(cap?.includes(shown("$1.00 → $3.00")), cap);

  const after = s.store.get(task.id);
  assert.deepEqual([after?.schedule, after?.brief, after?.model, after?.budgetUsd], [{ kind: "daily", time: "09:30" }, "Summarize the day's AI news, with links.", "sonnet", 3]);
  assert.ok(s.taskEvents().every((t) => t.id === task.id));
});

test("a change the owner refuses, answers in words or cancels leaves the task as it was", async () => {
  const s = setup({ tap: "不要" }, { write: "改成晚上" }, "cancel");
  const task = existing(s);
  const before = s.store.get(task.id);

  const refused = await s.call("task_update", { taskId: task.id, schedule: { kind: "daily", time: "09:30" } });
  const written = await s.call("task_update", { taskId: task.id, model: "opus" });
  const cancelled = await s.call("task_update", { taskId: task.id, budgetUsd: 10 });

  assert.deepEqual(s.store.get(task.id), before);
  assert.match(textOf(refused), /declined/);
  assert.ok(textOf(written).includes("改成晚上"));
  assert.equal(cancelled.isError, true);
  assert.equal(s.taskEvents().length, 1, "only the task's creation was announced");
});

test("resuming a task asks first, and the task runs again from now when confirmed", async () => {
  const s = setup({ tap: "不要" }, { tap: "确认" });
  const task = existing(s);
  await s.call("task_update", { taskId: task.id, status: "paused" });

  await s.call("task_update", { taskId: task.id, status: "active" });
  assert.equal(s.asked.length, 1);
  assert.equal(s.asked[0]?.header, "改任务");
  assert.ok((s.asked[0]?.question ?? "").includes("状态：已暂停 → 运行中"), s.asked[0]?.question);
  assert.equal(s.store.get(task.id)?.status, "paused", "refused");

  clock = new Date(T0.getTime() + 3_600_000);
  const resumed = await s.call("task_update", { taskId: task.id, status: "active" });
  assert.equal(s.store.get(task.id)?.status, "active");
  assert.equal(s.store.get(task.id)?.nextRunAt, "2026-10-28T00:00:00.000Z");
  assert.ok(textOf(resumed).includes("2026-10-28 08:00"), textOf(resumed));
  assert.match(textOf(resumed), /The owner confirmed the change\./);
  assert.doesNotMatch(textOf(await s.call("task_update", { taskId: task.id, status: "paused" })), /confirmed/, "a pause was not confirmed by anyone");
});

test("a change of title alone does not ask, and neither does a title with a pause", async () => {
  const s = setup();
  const task = existing(s);

  const renamed = await s.call("task_update", { taskId: task.id, title: "AI 早报" });
  assert.equal(s.asked.length, 0);
  assert.equal(s.store.get(task.id)?.title, "AI 早报");
  assert.equal(s.store.get(task.id)?.nextRunAt, task.nextRunAt, "the schedule is untouched");
  assert.match(textOf(renamed), /title/);

  await s.call("task_update", { taskId: task.id, title: "早报", status: "paused" });
  assert.equal(s.asked.length, 0);
  assert.deepEqual([s.store.get(task.id)?.title, s.store.get(task.id)?.status], ["早报", "paused"]);
});

test("a change that needs the tap carries the title change with it, and shows it", async () => {
  const s = setup({ tap: "确认" });
  const task = existing(s);
  await s.call("task_update", { taskId: task.id, title: "早报", model: "opus" });
  assert.equal(s.asked.length, 1);
  assert.ok((s.asked[0]?.question ?? "").includes("标题：每日 AI 简报 → 早报"), s.asked[0]?.question);
  assert.deepEqual([s.store.get(task.id)?.title, s.store.get(task.id)?.model], ["早报", "opus"]);
});

test("ending a task that is done already is an end, not a no-op: the store announces it, and the reply says the task is ended", async () => {
  const s = setup();
  const task = existing(s);
  await s.call("task_update", { taskId: task.id, status: "done" });
  const heard: string[] = [];
  s.store.onStatusChange((changed, previous) => heard.push(`${changed.id} ${previous} ${changed.status}`));

  const again = await s.call("task_update", { taskId: task.id, status: "done" });
  assert.equal(s.asked.length, 0);
  assert.deepEqual(heard, [`${task.id} done done`], "the stop is reached");
  assert.equal(again.isError, undefined);
  assert.match(textOf(again), /is ended/);
  assert.doesNotMatch(textOf(again), /nothing changed/i);

  await s.call("task_update", { taskId: task.id, status: "paused" });
  const pausedAgain = await s.call("task_update", { taskId: task.id, status: "paused" });
  assert.match(textOf(pausedAgain), /nothing changed/i, "only an end is announced again");
  assert.equal(heard.length, 2, "the pause was heard once, the repeated pause not");
});

test("a value the task already has is no change: nothing is asked and nothing is written", async () => {
  const s = setup();
  const task = existing(s, { model: "haiku" });
  const events = s.taskEvents().length;

  const same = await s.call("task_update", { taskId: task.id, schedule: { kind: "daily", time: "08:00" }, model: "haiku", status: "active", title: task.title });
  assert.equal(s.asked.length, 0);
  assert.match(textOf(same), /nothing changed/i);
  assert.equal(s.taskEvents().length, events);
  assert.deepEqual(s.store.get(task.id), task);

  const none = await s.call("task_update", { taskId: task.id });
  assert.equal(none.isError, true);
  assert.match(textOf(none), /at least one/i);
});

test("an unknown task id comes back as one line, with no question and no change", async () => {
  const s = setup();
  existing(s);
  const before = s.store.list();
  const result = await s.call("task_update", { taskId: "zzzzzz", schedule: { kind: "daily", time: "09:00" } });
  assert.equal(s.asked.length, 0);
  assert.equal(result.isError, true);
  assert.ok(textOf(result).includes("zzzzzz"));
  assert.ok(!textOf(result).includes("\n"));
  assert.deepEqual(s.store.list(), before);
});

test("a change the moment does not allow is refused after the tap, in one line, and the task is untouched", async () => {
  const s = setup({ tap: "确认" });
  const task = existing(s);
  const result = await s.call("task_update", { taskId: task.id, schedule: { kind: "once", at: "2026-10-26T00:00:00Z" } });
  assert.equal(s.asked.length, 1);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /already passed/);
  assert.ok(!textOf(result).includes("\n"));
  assert.deepEqual(s.store.get(task.id), task);
});

test("the question is held on the run's signal and on the call's: either one aborts it", async () => {
  const dir = path.join(tmp, `stack-${stacks++}`);
  const store = new TaskStore({ file: path.join(dir, "tasks.json"), events: new EventLog(path.join(dir, "events.jsonl")), now: () => clock });
  const seen: AbortSignal[] = [];
  const hold = (_questions: Question[], signal: AbortSignal) =>
    new Promise<QuestionOutcome>((resolve) => {
      seen.push(signal);
      signal.addEventListener("abort", () => resolve({ cancelled: true }), { once: true });
    });
  const run = new AbortController();
  const tools = taskToolDefinitions(store, hold, run.signal);
  const create = tools.find((t) => t.name === "task_create");
  assert.ok(create);

  const call = new AbortController();
  const first = create.handler(briefing as never, { signal: call.signal }) as Promise<Result>;
  call.abort();
  assert.equal((await first).isError, true);
  const second = create.handler(briefing as never, {}) as Promise<Result>;
  run.abort();
  assert.equal((await second).isError, true);
  assert.equal(seen.length, 2);
  assert.equal(store.list().length, 0);
});

test("task_list names the zone and gives every task with its id, status, schedule, next run, model, cap and the brief's first line", async () => {
  const s = setup();
  assert.match(textOf(await s.call("task_list", {})), /Asia\/Taipei.*no tasks/is);

  const a = existing(s, { title: "每日 AI 简报", brief: "\nSummarize the day's AI news.\nSecond line stays out.", model: "haiku", budgetUsd: 0.5 });
  clock = new Date(T0.getTime() + 60_000);
  const b = s.store.create({ title: "周报", brief: "Weekly note.", schedule: { kind: "weekly", days: [5], time: "17:00" } }, "manual");
  s.store.update(b.id, { status: "paused" });
  const c = s.store.create({ title: "已结束的", brief: "Old.", schedule: { kind: "interval", hours: 12 } }, "chat");
  s.store.update(c.id, { status: "done" });

  const text = textOf(await s.call("task_list", {}));
  assert.ok(text.includes("Asia/Taipei"));
  const lines = text.split("\n").filter((l) => l.includes(a.id) || l.includes(b.id) || l.includes(c.id));
  assert.equal(lines.length, 3, text);
  const lineOf = (task: Task) => lines.find((l) => l.includes(task.id)) ?? "";
  for (const word of ["每日 AI 简报", "active", "每天 08:00", "2026-10-28 08:00", "haiku", "$0.50", "Summarize the day's AI news."]) {
    assert.ok(lineOf(a).includes(word), `${word} in ${lineOf(a)}`);
  }
  assert.ok(!text.includes("Second line stays out."));
  for (const word of ["周报", "paused", "每周五 17:00", "haiku", "$2.00", "Weekly note."]) assert.ok(lineOf(b).includes(word), `${word} in ${lineOf(b)}`);
  assert.ok(/no next run/i.test(lineOf(b)), lineOf(b));
  for (const word of ["已结束的", "done", "每 12 小时"]) assert.ok(lineOf(c).includes(word), `${word} in ${lineOf(c)}`);
  assert.equal(s.asked.length, 0, "listing asks nothing");
});

test("task_create makes a task for a bot: the card names the bot on the line after the title, and the task stores the bot's id", async () => {
  const s = setup({ tap: "确认" });
  const result = await s.call("task_create", { ...briefing, botId: "tax" });

  assert.equal(s.asked.length, 1);
  const lines = (s.asked[0]?.question ?? "").split("\n");
  assert.equal(lines[0], shown("创建定时任务「每日 AI 简报」？"));
  assert.equal(lines[1], shown("由 bot「报税助手」（tax）执行"));
  assert.ok(lines.some((l) => l.includes(shown("每天 08:00（Asia/Taipei）"))), "the rest of the card is as before");

  const [task] = s.store.list();
  assert.equal(task?.botId, "tax");
  assert.equal(task?.status, "active");
  assert.match(textOf(result), /^Created task \S+ "每日 AI 简报" \(bot tax\)/);
  assert.equal(result.isError, undefined);
});

test("botId alfred stores no botId, and its card is the card of a task without one", async () => {
  const s = setup({ tap: "确认" }, { tap: "确认" });
  await s.call("task_create", briefing);
  const named = await s.call("task_create", { ...briefing, botId: "alfred" });

  assert.equal(s.asked.length, 2);
  assert.equal(s.asked[1]?.question, s.asked[0]?.question);
  assert.ok(!(s.asked[0]?.question ?? "").includes("由 bot"), "Alfred's card has no bot line");
  assert.deepEqual(
    s.store.list().map((t) => t.botId),
    [undefined, undefined],
  );
  assert.equal(named.isError, undefined);
  assert.ok(!textOf(named).includes("bot"), "its result names no bot");
});

test("an unknown bot id is refused before the owner is asked, in one line that names the ids there are", async () => {
  const s = setup();
  for (const botId of ["zzz", "Tax", "TAX", ""]) {
    const result = await s.call("task_create", { ...briefing, botId });
    assert.equal(result.isError, true, botId);
    assert.equal(textOf(result), `No task was created: there is no bot "${botId}". The bots are: tax.`);
  }
  assert.equal(s.asked.length, 0);
  assert.equal(s.store.list().length, 0);
});

test("a bot's name is shown literally on its card, Markdown and a tap-like word included", async () => {
  const s = setup({ tap: "不要" });
  const name = "报税 `x` 确认 ](x) *粗*";
  s.bots?.create({ ...TAX, id: "tricky", name });
  await s.call("task_create", { ...briefing, botId: "tricky" });
  const lines = (s.asked[0]?.question ?? "").split("\n");
  assert.equal(lines[1], shown(`由 bot「${name}」（tricky）执行`));
});

test("typing 确认 instead of tapping creates nothing for a bot's task either", async () => {
  const s = setup({ write: "确认" });
  const result = await s.call("task_create", { ...briefing, botId: "tax" });
  assert.equal(s.store.list().length, 0);
  assert.match(textOf(result), /did not tap/);
  assert.deepEqual(s.taskEvents(), []);
});

test("without a bot store, a task for a bot is refused in one line and asks nothing; alfred still makes Alfred's task", async () => {
  const s = setupWithoutBots({ tap: "确认" });
  const refused = await s.call("task_create", { ...briefing, botId: "tax" });
  assert.equal(refused.isError, true);
  assert.equal(textOf(refused), "No task was created: bots cannot be given tasks here, so leave botId out.");
  assert.equal(s.asked.length, 0);

  const plain = await s.call("task_create", { ...briefing, botId: "alfred" });
  assert.equal(plain.isError, undefined);
  assert.equal(s.store.list()[0]?.botId, undefined);
});

test("task_list lists a bot's task too, with its bot on its line", async () => {
  const s = setup();
  const mine = existing(s);
  const bots = existing(s, { botId: "tax", title: "税务提醒" });

  const text = textOf(await s.call("task_list", {}));
  const lineOf = (task: Task) => text.split("\n").find((l) => l.includes(task.id)) ?? "";
  assert.ok(lineOf(bots).includes("税务提醒") && lineOf(bots).includes("bot tax"), lineOf(bots));
  assert.ok(!lineOf(mine).includes("bot"), "Alfred's line names no bot");
  assert.equal(s.asked.length, 0);
});

test("task_update changes a bot's task by the same rules, and its card names the bot on the line after the title", async () => {
  const s = setup({ tap: "确认" }, { tap: "不要" });
  const bots = existing(s, { botId: "tax", title: "税务提醒" });

  await s.call("task_update", { taskId: bots.id, model: "opus" });
  const lines = (s.asked[0]?.question ?? "").split("\n");
  assert.equal(lines[0], shown(`修改定时任务「税务提醒」（${bots.id}）？`));
  assert.equal(lines[1], shown("由 bot「报税助手」（tax）执行"));
  assert.equal(s.store.get(bots.id)?.model, "opus");

  await s.call("task_update", { taskId: bots.id, model: "sonnet" });
  assert.equal(s.store.get(bots.id)?.model, "opus", "refused");

  const paused = await s.call("task_update", { taskId: bots.id, status: "paused" });
  assert.equal(s.asked.length, 2, "a pause asks nothing");
  assert.equal(s.store.get(bots.id)?.status, "paused");
  assert.equal(paused.isError, undefined);
  assert.equal(s.store.get(bots.id)?.botId, "tax", "a change keeps the bot");
});

test("task_update has no botId field: a task cannot be moved to another bot", () => {
  const s = setup();
  const def = s.tools.find((t) => t.name === "task_update");
  assert.ok(def);
  assert.equal("botId" in def.inputSchema, false);
});

test("neither task tool takes webhook: the owner marks a task webhook-triggerable in the app, not the agent", async () => {
  const s = setup();
  for (const name of ["task_create", "task_update"]) {
    const def = s.tools.find((t) => t.name === name);
    assert.ok(def, name);
    assert.equal("webhook" in def.inputSchema, false, `${name} has no webhook input`);
  }
  const task = existing(s);
  const result = await s.call("task_update", { taskId: task.id, webhook: true, status: "paused" });
  assert.equal(result.isError, undefined, "the rest of the call goes through");
  assert.equal(s.store.get(task.id)?.webhook, undefined, "the flag is not written");
});

/** Runs `body` with the monthly setting at `value` (unset when undefined), and puts it back. */
async function withMonthly<T>(value: string | undefined, body: () => Promise<T> | T): Promise<T> {
  const before = process.env.ALFRED_MONTHLY_TASKS;
  if (value === undefined) delete process.env.ALFRED_MONTHLY_TASKS;
  else process.env.ALFRED_MONTHLY_TASKS = value;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.ALFRED_MONTHLY_TASKS;
    else process.env.ALFRED_MONTHLY_TASKS = before;
  }
}

test("describeSchedule says the days of a month and the last day", () => {
  assert.equal(describeSchedule({ kind: "monthly", days: [1, 2, 3], time: "09:00" }), "每月 1、2、3 日 09:00");
  assert.equal(describeSchedule({ kind: "monthly", days: [1, 2, 3], time: "09:00", until: "2026-12-31" }), "每月 1、2、3 日 09:00，到 2026-12-31 为止");
  assert.equal(describeSchedule({ kind: "daily", time: "08:00", until: "2026-12-31" }), "每天 08:00，到 2026-12-31 为止");
  assert.equal(describeSchedule({ kind: "interval", hours: 1, until: "2026-12-31" }), "每小时，到 2026-12-31 为止");
});

test("task_create with a monthly schedule and a last day shows both on the card, and creates the task with the right first run", async () => {
  await withMonthly("1", async () => {
    const s = setup({ tap: "确认" });
    const schedule = { kind: "monthly", days: [1, 2, 3, 4, 5], time: "09:00", until: "2027-03-31" };
    const result = await s.call("task_create", { ...briefing, schedule });
    assert.ok((s.asked[0]?.question ?? "").includes(shown("时间：每月 1、2、3、4、5 日 09:00，到 2027-03-31 为止（Asia/Taipei）")), s.asked[0]?.question);
    const [task] = s.store.list();
    assert.deepEqual(task?.schedule, schedule);
    assert.equal(task?.nextRunAt, "2026-11-01T01:00:00.000Z", "the 1st, 09:00 in Taipei");
    assert.ok(textOf(result).includes("2026-11-01 09:00"), textOf(result));
  });
});

test("task_create refuses a monthly schedule while the setting is off, before asking the owner, and the tool says what it can offer", async () => {
  await withMonthly(undefined, async () => {
    const s = setup();
    const create = s.tools.find((t) => t.name === "task_create");
    const help = (create?.inputSchema as Record<string, z.ZodType>)["schedule"]?.description ?? "";
    assert.ok(!help.includes("monthly"), "the agent is not told of a kind it cannot use");
    assert.ok(help.includes("until"), "but it is told of a last day");
    const result = await s.call("task_create", { ...briefing, schedule: { kind: "monthly", days: [1], time: "09:00" } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /No task was created: Monthly schedules are not turned on/);
    assert.equal(s.asked.length, 0, "no card for a task that cannot be made");
    assert.equal(s.store.list().length, 0);
    const task = existing(s);
    const changed = await s.call("task_update", { taskId: task.id, schedule: { kind: "monthly", days: [1], time: "09:00" } });
    assert.equal(changed.isError, true);
    assert.deepEqual(s.store.get(task.id)?.schedule, daily);
    assert.equal(s.asked.length, 0);
  });
  await withMonthly("1", () => {
    const create = setup().tools.find((t) => t.name === "task_create");
    assert.match((create?.inputSchema as Record<string, z.ZodType>)["schedule"]?.description ?? "", /monthly/);
  });
});

test("a last day on a one-time schedule, a malformed one and one that has passed are refused, and nothing is created", async () => {
  const s = setup();
  await assert.rejects(() => s.call("task_create", { ...briefing, schedule: { kind: "once", at: "2026-11-01T00:00:00.000Z", until: "2026-12-31" } }));
  await assert.rejects(() => s.call("task_create", { ...briefing, schedule: { ...daily, until: "2026-02-30" } }));
  assert.equal(s.asked.length, 0, "refused before the owner is asked");
  const past = setup({ tap: "确认" });
  const result = await past.call("task_create", { ...briefing, schedule: { ...daily, until: "2026-10-26" } });
  assert.equal(result.isError, true, "the store refuses it after the tap");
  assert.match(textOf(result), /No task was created: .*no run left/);
  assert.equal(past.store.list().length, 0);
});

test("task_update shows a changed last day as old → new on the card, and a task_update that only moves the last day is a change", async () => {
  const s = setup({ tap: "确认" });
  const task = existing(s, { schedule: { ...daily, until: "2026-12-31" } });
  const result = await s.call("task_update", { taskId: task.id, schedule: { ...daily, until: "2027-06-30" } });
  const text = s.asked[0]?.question ?? "";
  assert.ok(text.includes(shown("时间：每天 08:00，到 2026-12-31 为止 → 每天 08:00，到 2027-06-30 为止（Asia/Taipei）")), text);
  assert.deepEqual(s.store.get(task.id)?.schedule, { ...daily, until: "2027-06-30" });
  assert.equal(result.isError, undefined);
});
