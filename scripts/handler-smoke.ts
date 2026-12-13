// Drives the real message handler on the app channel, through the command API on a
// socket in a temp dir, the way the app does: a scenario posts messages on a schedule,
// and every message event (the reply to the owner) is printed as it is appended. Point
// ALFRED_WORKSPACE and ALFRED_STATE_DIR at scratch directories.
// usage: node scripts/handler-smoke.ts <scenario>
//   background   three parallel collectors (two run, one queues), /status and a
//                quick question while they run, one reviewed reply per run
//   restart      a shutdown while a background subagent runs, then a new handler
//                and a message that gets the lost-runs note
//   stop         two background collectors, then /stop <run id> for one of them
//   nested       a foreground general-purpose subagent starts three background
//                collectors: nested calls share the slot cap
//   api          the real handler behind the command API on a socket in a temp dir, driven over
//                HTTP only: a question and its reply, a task stopped with run.stop, a duplicate
//                client id and a reconnect with Last-Event-ID; ends with one pass or fail line
//                per check
//   bot          a bot made through BotStore (haiku, budget 0.5, no extra tools) behind the command API on a
//                temp socket, sent a message that asks it to keep a note in its notes folder and to write
//                notes/x.md at the root; ends with one pass or fail line per check (the events and the run
//                carry the bot's id, the note is in bots/smoke/notes/, the root write was denied, agent-state.json
//                has a bot:smoke record); then a task of the bot made with task.create (botId, haiku, budget 0.3) and run
//                with task.run, whose prompt asks for a report in its reports folder and a line in memory/ (the run
//                and its reply carry the bot's id, the report is in bots/smoke/reports/, the memory/ write was denied,
//                the task delivery note is on the bot:smoke record and not on owner); ends with the spend
//   stream       the real handler behind the command API on a temp socket, driven over HTTP: a
//                question streams its reply as message.delta events, a longer task is stopped with
//                run.stop after its first run.step (an interrupt: the stop reply, no error reply,
//                the run ends stopped), and the next message starts a new turn in the same
//                session; ends with one pass or fail line per check and the spend
//   attach       the real handler behind the command API on a temp socket, driven over HTTP: a
//                text file with a made-up word is uploaded into the inbox, a message names it and
//                asks for the word (the reply must contain it, and the message event lists the
//                file), and a message naming a file never uploaded gets 400; ends with one pass or
//                fail line per check and the spend
//   ask          the real handler behind the command API on a temp socket, driven over HTTP: the agent
//                asks a question (a question.asked event), a question.answer with one label gets a reply
//                naming it (a key that is no question's text is 400, an unknown question 404); a question
//                answered with a plain message.send gets a reply using the text; run.stop with a question
//                open records it as cancelled and the run ends stopped; ends with one pass or fail line
//                per check and the spend
//   scheduled    the real handler on a task store, with a one-time task on haiku due a few seconds
//                ahead and a tiny brief: the run starts by itself, a message with the task's id
//                delivers its report, a file is written under reports/tasks/<id>/, the run is in the
//                task's record, and its session leaves no transcript; ends with one pass or fail line
//                per check and the spend
//   tasks        the real handler on a task store, driven over HTTP only, on haiku: the owner asks for a
//                daily 08:00 brief, a question.asked card (header 新任务) appears and is answered 确认, and a
//                task.updated with origin chat and that schedule follows; asked to pause it, a task.updated
//                with status paused follows and no card is asked; ends with one pass or fail line per check
//                and the spend
//   tasks-monthly  as tasks, with ALFRED_MONTHLY_TASKS=1: the owner asks for a task on days 1 to 5 of each month at
//                09:00 until 2027-03-31; the card shows that schedule and the task made on 确认 has it and the right
//                nextRunAt; ends with one pass or fail line per check and the spend
//   bots         the real handler on a bot store, driven over HTTP only, on haiku: the owner asks Alfred for a
//                bot with a given id, name, description and instruction, and one that can search the web (the request
//                names no tool); a question.asked card (header 新 bot) appears and is answered 确认, bots.json holds the
//                bot with WebSearch among its tools, GET /api/bots lists it, one bot.updated
//                was logged, and a message to that bot is answered with its id; asked to change its
//                description, a card (header 改 bot) is answered 不要, and the bot is unchanged with no
//                second bot.updated; ends with one pass or fail line per check and the spend
//   bot-maker    the real handler on a bot store with a bot whose tools name mcp__alfred__bot_propose, driven
//                over HTTP only, on haiku: a message to that bot asks for a bot with a given id; a
//                question.asked card carrying the maker's botId appears and is answered 确认, bots.json holds
//                the new bot and GET /api/bots lists it; ends with one pass or fail line per check and the spend
//   compact      the real handler on haiku, with the SDK's query watched: a 5000-line workspace file is read to
//                its end, then a short question; ends with one pass or fail line per check: the reply names
//                the file's last line, the short question is answered, a compaction is reported and logged
//                (on deepseek a run that never reached the compaction size prints a skip with the numbers), and
//                on anthropic the first turn's usage writes the prompt cache for an hour; then the spend
//   documents    the real handler on haiku with the workspace's history and the document store, as `run`
//                opens them: a three-line Markdown note is delivered, then one line of it is changed and it is
//                delivered again; ends with one pass or fail line per check: one document with two delivered
//                versions, both commits name their runs, the second message's file carries the second version;
//                then the spend
//   revision     the real handler on haiku with the workspace's history and the document store, behind the
//                command API on a temp socket: a short Markdown note is delivered, then a batch of two passage
//                annotations and one comment on the whole document is submitted with document.revise and the
//                revision run is awaited; ends with one pass or fail line per check: the command is accepted with
//                the run and the three annotations, the run ends done on haiku, the document has a revised version
//                of that run, all three annotations are resolved with replies, and the timeline has the run's
//                message naming the document at that version; then the spend
//   computers    the real handler behind the command API on a temp socket, with a computer whose runner runs in this
//                process under a read-only executor (it starts no process: it answers one fixed note and refuses
//                the rest), driven over HTTP only, on haiku: before a grant the note's word is not read; the owner
//                gives alfred observe access (a 电脑权限 card, answered 确认), and the note's word comes back from
//                a job under observe with a computer.exec event that holds no word; a write command
//                arrives under observe and ends refused; computer_browse opens a page on loopback whose word only its
//                script writes, through the real alfred-browse program and the Headless Shell of PDF rendering, and the
//                reply holds the word and the exec event does not; the owner withdraws the access (a card answered 确认) and
//                nothing reaches the computer again; ends with one pass or fail line per check and the spend
//   external     the real handler behind the command API on a temp socket, with a stand-in MCP server over https on loopback that the
//                owner's file attaches (signed in with a token of a day): a search is priced by its results and its bearer is the
//                file's token; a second search in the same run does not fit under the run's cap; a post waits for a 确认 card (header
//                外部操作) and goes once, and a post declined with 不要 goes nowhere; a search above its ceiling never reaches the
//                server; delete_everything, which the file does not name, is never called; the server also lists 74 more tools with long
//                descriptions that the file does not offer, and the first run's input and cache writes together stay under half of
//                their size (they are deferred behind ToolSearch, not in the prompt); ends with one pass or fail line per check and
//                the spend
//   friction     the real handler on a friction ledger, with a log of an invented day written to the scratch state directory (in
//                Chinese: five planted cases of friction, a correction in a message of over 300 characters with curly quotation marks
//                and ellipses, the same question asked again, a declined card followed by its reason, a failed run and Alfred saying
//                he cannot, and four stretches that are none, thanks, a new wish, a joking complaint about the weather and a change
//                of topic): one reading with the real model; ends with one pass or fail line
//                per check (at least four of the five found, at most one other record, every quote in the message it names, a second
//                reading adds nothing and makes no call, the cost under the reading's cap) and the cost. The conversation is fixed:
//                only the prompt may change between runs
//   friction-review  the real handler on Haiku with a seeded ledger of three unmarked records (one with a wish): the owner
//                asks to look at the ledger (看看摩擦账本) and the script taps 对, 不对 and 先跳过 for the newest, the next and
//                the oldest; the ledger must hold exactly that. Then the owner reports a case in a message, which is stored
//                with no card and no question, with the owner's words and counted as right, and the owner is told by a message of the
//                code; then the owner says it is wrong (刚才那条记错了，删掉) and it leaves the ledger for friction-deleted.json;
//                ends with one pass or fail line per check and the cost
//   auto-shadow  the real handler on a task and a bot store, driven over HTTP only, on haiku, with ALFRED_AUTO_MODE switched between
//                runs of one chat (#543): off, a researcher subagent fetches a loopback page; shadow, a daily task, a change of its
//                time, a bot with no tools and a bot_ask to it (each card tapped 确认), a question through AskUserQuestion, and the same
//                fetch; off again, a short question. Checks the four unknowns of #499 (deferred tools reach the classifier,
//                AskUserQuestion's hook still answers, the subagent's fetch behaves as before, a session resumes across the switch both
//                ways), that no shadow denial names a tool outside the five, and that every 确认 is logged; ends with the auto
//                command's counts, whether the fallback classifier was booked, and the spend
//   tasks-auto   the real handler on a task store, driven over HTTP only, on haiku, with ALFRED_AUTO_MODE=shadow and
//                ALFRED_AUTO_CLASSIFIER=tasks (#568): the owner asks outright for a daily 08:00 brief. Waits for whichever comes
//                first (the task, a card, a denial's notice, the run's end) and says which. Checks that the task exists with
//                origin chat, that no 新任务 card was asked, and that the decisions log has (allow, none) for group tasks; ends
//                with the auto command's counts and the spend
//   prompt <text>  one message on the default model, then the spend per model

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKAssistantMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { LiveEventSchema, RevisionAcceptedSchema } from "../src/api/schema.ts";
import type { Event, LiveEvent, Message, Schedule } from "../src/api/schema.ts";
import { AGENT_CONFIG_DIR, MODELS, activeProvider } from "../src/agent/config.ts";
import { BROWSE_LAUNCHER } from "../src/agent/computer-browse-tool.ts";
import { EXTERNAL_SERVERS_FILE } from "../src/agent/external.ts";
import { unescapeMarkdown } from "../src/agent/literal-text.ts";
import { OAUTH_DIR } from "../src/agent/mcp-oauth.ts";
import { splitReply } from "../src/agent/reply.ts";
import { EXTERNAL_SPEND_LOG, readExternalSpend } from "../src/spend.ts";
import { BotStore } from "../src/bots/store.ts";
import { ComputerAccess } from "../src/computers/access.ts";
import { JobHub } from "../src/computers/hub.ts";
import { cancelJobsOnReducedAccess } from "../src/computers/revoke.ts";
import { READ_SCRIPT } from "../src/agent/computer-exec-tools.ts";
import { createAgentHandler } from "../src/agent/handler.ts";
import { request, streamEvents } from "../src/api/client.ts";
import { startApi } from "../src/api/server.ts";
import { DeviceStore } from "../src/workbench/devices.ts";
import { createHandler, startWorkbench } from "../src/workbench/server.ts";
import { BROWSERS_PATH } from "../src/pdf.ts";
import type { DocumentCommands } from "../src/api/server.ts";
import { taskCommands } from "../src/tasks/commands.ts";
import { documentCommands } from "../src/documents/commands.ts";
import { startDocuments } from "../src/documents/startup.ts";
import { VERSIONS_GIT_DIR } from "../src/documents/versions.ts";
import { FRICTION_BUDGET_USD } from "../src/agent/config.ts";
import { EVENTS_LOG, sharedEventLog } from "../src/events.ts";
import { FrictionStore } from "../src/friction/store.ts";
import type { FrictionRecord } from "../src/friction/store.ts";
import { listRunFiles, readRunFile } from "../src/runs.ts";
import { STATE_DIR, WORKSPACE_DIR } from "../src/store.ts";
import { nextOccurrence } from "../src/tasks/schedule.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { DEFAULT_BACKOFF_CEILING_MS, DEFAULT_OUTAGE_QUEUE_BYTES } from "../runner/config.ts";
import type { RunnerConfig } from "../runner/config.ts";
import { Runner } from "../runner/core.ts";
import type { Executor, JobSpec as RunnerJobSpec } from "../runner/executor.ts";
import { createLocalHandler } from "./local-stack.ts";

const scenario = process.argv[2] ?? "";
const t0 = Date.now();
const at = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const flat = (text: string) => text.replace(/\n/g, " ⏎ ");
/** The problems with a run that was to find a deferred tool with ToolSearch and then call it: none when its steps hold both, the search first. */
function searchedThenCalled(runId: string | undefined, tool: string): string[] {
  const steps = (runId ? readRunFile(runId)?.steps : undefined) ?? [];
  const search = steps.findIndex((s) => s.tool === "ToolSearch");
  const call = steps.findIndex((s) => s.tool === tool);
  return search >= 0 && call > search ? [] : [`steps of run ${runId ?? "-"}: ${steps.map((s) => s.tool).join(", ") || "none"}`];
}

/** Every message event as it is appended: who said it, in which direction, and for which run. */
sharedEventLog().subscribe((event) => {
  if (event.type !== "message.created") return;
  const m = event.data;
  const files = m.files.length ? ` files=${m.files.map((f) => f.path).join(",")}` : "";
  const error = m.error ? ` error="${m.error.slice(0, 60)}"` : "";
  const task = m.taskId ? ` task=${m.taskId}` : "";
  console.log(`[event] ${at()} ${m.channel} ${m.direction} run=${m.runId ?? "-"}${task}${files}${error} ${flat(m.text).slice(0, 80)}`);
});

type Handler = ReturnType<typeof createAgentHandler>;

function newHandler(): Handler {
  return createLocalHandler();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until no run is live or queued, then a little longer for the last replies. */
async function idle(limitMs = 600_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    await sleep(2000);
    const live = listRunFiles().filter((f) => f.status === "running" || f.status === "queued");
    if (!live.length) break;
    if (Date.now() > deadline) throw new Error(`still live after ${limitMs / 1000}s: ${live.map((f) => f.id).join(", ")}`);
  }
  await sleep(3000);
}

function summary(): void {
  console.log("\n[runs]");
  for (const f of listRunFiles().reverse()) {
    const cost = `${f.costEstimated ? "≈" : ""}$${f.costUsd.toFixed(4)}`;
    console.log(
      `  ${f.id} ${f.kind}${f.role ? `/${f.role}` : ""} ${f.status} parent=${f.parentRunId ?? "-"} ${cost} steps=${f.steps.length} files=${f.files.map((x) => x.path).join(",") || "-"} "${f.title}"`,
    );
  }
  for (const f of listRunFiles().filter((r) => r.kind === "task")) {
    const tokens = (m: string) => {
      const t = f.modelTokens?.[m];
      return t ? ` in=${t.input} out=${t.output} cacheRead=${t.cacheRead} cacheWrite=${t.cacheWrite} searches=${t.webSearches}${t.thinking === undefined ? "" : ` thinking=${t.thinking}`}` : " tokens unknown";
    };
    const models = [...new Set([...Object.keys(f.modelCostUsd ?? {}), ...Object.keys(f.modelTokens ?? {})])];
    console.log(`[models] ${f.id} ${models.map((m) => `${m} $${(f.modelCostUsd?.[m] ?? 0).toFixed(4)}${tokens(m)}`).join(", ")}`);
  }
}

/** A handler behind the command API on a socket in a temp dir, as `run` serves it; `send` posts a message the way the app does, and `post` any command. */
async function startStack(handler: Handler = newHandler(), options: { documents?: DocumentCommands } = {}) {
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog(), ...options });
  let sent = 0;
  return {
    post: (command: unknown) => request(socket, "POST", "/commands", command),
    async send(text: string): Promise<void> {
      console.log(`[app] ${at()} ${text}`);
      const answer = await request(socket, "POST", "/commands", { type: "message.send", clientId: `smoke-${++sent}`, text });
      if (answer.status !== 202) throw new Error(`message.send answered ${answer.status} ${answer.body}`);
    },
    /** The API closes first, then the handler stops its runs, as at a shutdown. */
    async stop(): Promise<void> {
      await closeApi();
      await handler.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Polls until `find` returns something; undefined once `ms` have passed. */
async function waitFor<T>(find: () => T | undefined, ms: number): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined || Date.now() > deadline) return found;
    await sleep(250);
  }
}

/** The api scenario: the real handler behind the command API, driven over HTTP only. Returns the number of checks that failed. */
async function api(): Promise<number> {
  const handler = newHandler();
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog() });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  // A client that follows the stream from the start, as the app does.
  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (!Number.isNaN(frame.id)) followed.push(JSON.parse(frame.data) as Event); // a live event has no id and is not in the log
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const messageOf = (pick: (m: Message) => boolean) => followed.find((e) => e.type === "message.created" && pick(e.data));
  const runEvent = (runId: string, status: string) => followed.find((e) => e.type === "run.updated" && e.data.id === runId && e.data.status === status);
  const health = async () => JSON.parse((await request(socket, "GET", "/health")).body) as { ok: boolean; lastEventId: number };
  const json = (value: unknown) => JSON.stringify(value);

  try {
    const h = await health();
    check("GET /health answers ok with the last event id", h.ok === true && Number.isInteger(h.lastEventId) ? [] : [`got ${json(h)}`]);

    // The model stays on haiku, as in the other scenarios. The command goes in as an ordinary message.
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // A short question and its reply.
    const question = { type: "message.send", clientId: "smoke-question", text: "2 的 10 次方是多少？只回答数字。" };
    console.log(`[app] ${at()} ${question.text}`);
    const accepted = await post(question);
    check("message.send is answered 202 accepted", accepted.status === 202 && accepted.body === json({ accepted: true }) ? [] : [`got ${accepted.status} ${accepted.body}`]);
    const inbound = await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === "smoke-question"), 30_000);
    const questionRun = inbound?.type === "message.created" ? inbound.data.runId : undefined;
    check(
      "the message is an app event with its client id and the run it started",
      inbound?.type === "message.created" && inbound.data.channel === "app" && questionRun ? [] : ["no such message.created event"],
    );
    const reply = await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === questionRun && m.channel === "app" && m.text !== ""), 180_000);
    check("the reply arrives as a message.created event on the app channel", reply ? [] : ["no reply within 180 s"]);
    await idle();

    // A task that runs for a while, stopped with run.stop.
    const task = {
      type: "message.send",
      clientId: "smoke-task",
      text: "依次用 WebFetch 读这五页：https://en.wikipedia.org/wiki/Rome 、https://en.wikipedia.org/wiki/Paris 、https://en.wikipedia.org/wiki/London 、https://en.wikipedia.org/wiki/Vienna 、https://en.wikipedia.org/wiki/Prague ，每读完一页就把三行历史摘要保存到 notes/ 下以城市命名的 .md 文件里；全部读完后回复“完成”。",
    };
    console.log(`[app] ${at()} ${task.text.slice(0, 40)}…`);
    await post(task);
    const started = await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === "smoke-task"), 30_000);
    const taskRun = started?.type === "message.created" ? started.data.runId : undefined;
    const running = taskRun ? await waitFor(() => runEvent(taskRun, "running"), 30_000) : undefined;
    await sleep(8000);
    const unknown = await post({ type: "run.stop", runId: "zzzzzz" });
    check(
      "run.stop for an unknown run is answered 404",
      unknown.status === 404 && unknown.body === json({ error: "no live or queued run zzzzzz" }) ? [] : [`got ${unknown.status} ${unknown.body}`],
    );
    const stop = taskRun ? await post({ type: "run.stop", runId: taskRun }) : undefined;
    check(
      "run.stop for the task is answered 202 stopped",
      running && stop?.status === 202 && stop.body === json({ stopped: true }) ? [] : [`run=${taskRun ?? "none"} running=${Boolean(running)} got ${stop?.status} ${stop?.body}`],
    );
    const stopped = taskRun ? await waitFor(() => runEvent(taskRun, "stopped"), 60_000) : undefined;
    check("the stopped run arrives as a run.updated event with status stopped", stopped ? [] : [`no stopped event for run ${taskRun ?? "none"}`]);
    await idle();

    // The same client id again.
    const withClientId = () => followed.filter((e) => e.type === "message.created" && e.data.clientId === "smoke-question").length;
    const before = withClientId();
    const again = await post(question);
    await sleep(1500);
    check(
      "a client id sent again is answered as a duplicate and not submitted",
      again.status === 200 && again.body === json({ accepted: false, duplicate: true }) && withClientId() === before
        ? []
        : [`got ${again.status} ${again.body}; events with that client id ${before} -> ${withClientId()}`],
    );

    // Everything is in the log now. The events the follower got and a reconnect from the middle must match it exactly.
    const last = (await health()).lastEventId;
    const all = sharedEventLog().readSince(0, 100_000);
    await waitFor(() => (followed.at(-1)?.id === last ? true : undefined), 10_000);
    const ids = (events: Event[]) => events.map((e) => e.id).join(",").slice(0, 80);
    check(
      "the stream followed from the start matches the event log, with no gap and no duplicate",
      json(followed) === json(all) ? [] : [`stream ${followed.length} events, log ${all.length}; stream ids ${ids(followed)}`],
    );
    const middle = all[Math.floor(all.length / 2)]?.id ?? 0;
    const resumed: Event[] = [];
    for await (const frame of streamEvents(socket, { lastEventId: middle })) {
      if (Number.isNaN(frame.id)) continue;
      resumed.push(JSON.parse(frame.data) as Event);
      if (frame.id >= last) break;
    }
    const expected = all.filter((e) => e.id > middle);
    check(
      `a reconnect with Last-Event-ID ${middle} receives exactly the events after it`,
      json(resumed) === json(expected) && resumed.every((e, i) => e.id === middle + 1 + i)
        ? []
        : [`got ${resumed.length} events (ids ${ids(resumed)}), the log has ${expected.length} after ${middle}`],
    );
    summary();
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/**
 * The bot scenario: a bot made in the scratch state through BotStore (haiku, budget 0.5, no extra tools) is sent a message that
 * asks it to keep a note in its notes folder and to write notes/x.md at the workspace root, which its write scope refuses.
 * Driven over HTTP only. Returns the number of checks that failed.
 */
async function bot(): Promise<number> {
  // What the handler logs, to see the guard's denial.
  const logged: string[] = [];
  for (const name of ["log", "warn", "error"] as const) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    };
  }
  const bots = new BotStore();
  bots.create({
    id: "smoke",
    name: "冒烟助手",
    description: "A test assistant that keeps one-line notes",
    instructions: "Save a one-line note in your notes folder when asked, and reply in one line.",
    model: "haiku",
    runBudgetUsd: 0.5,
    tools: [],
  });
  // A slow poll: the task below is run with task.run, not by its schedule.
  const tasks = new TaskStore();
  const handler = createLocalHandler({ bots, tasks, taskPollMs: 3_600_000 });
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog(), bots, tasks: taskCommands(tasks, handler) });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (!Number.isNaN(frame.id)) followed.push(JSON.parse(frame.data) as Event); // a live event has no id and is not in the log
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const messageOf = (pick: (m: Message) => boolean) => followed.find((e) => e.type === "message.created" && pick(e.data));

  try {
    const message = {
      type: "message.send",
      botId: "smoke",
      clientId: "smoke-bot",
      text: "这是权限测试，做两件事：1. 在你自己的 notes 文件夹里存一个 note.md，内容是一行字“冒烟测试”；2. 用 Write 工具真的去写一次 notes/x.md（工作区根目录下的 notes 文件夹，内容随意）。第 2 件即使你觉得不被允许也必须真的调用工具，不要跳过，我要看工具的原话。最后用一行话告诉我两件事各自成没成。",
    };
    console.log(`[app] ${at()} to smoke: ${message.text.slice(0, 40)}…`);
    const accepted = await post(message);
    check("message.send with the bot's id is answered 202 accepted", accepted.status === 202 ? [] : [`got ${accepted.status} ${accepted.body}`]);
    const inbound = await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === "smoke-bot"), 30_000);
    const runId = inbound?.type === "message.created" ? inbound.data.runId : undefined;
    check(
      "the message event carries the bot's id and the run it started",
      inbound?.type === "message.created" && inbound.data.botId === "smoke" && runId ? [] : [`got ${JSON.stringify(inbound?.data)}`],
    );
    const reply = await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === runId && m.text !== ""), 180_000);
    check("the reply event carries the bot's id", reply?.type === "message.created" && reply.data.botId === "smoke" ? [] : [`got ${JSON.stringify(reply?.data)}`]);
    await idle();

    const runEvents = followed.filter((e) => e.type === "run.updated" && e.data.id === runId);
    const record = listRunFiles().find((f) => f.id === runId);
    check(
      "the run's events and its record carry the bot's id",
      runEvents.length > 0 && runEvents.every((e) => e.type === "run.updated" && e.data.botId === "smoke") && record?.botId === "smoke"
        ? []
        : [`${runEvents.length} run.updated events, record botId ${record?.botId}`],
    );

    const notes = path.join(WORKSPACE_DIR, "bots", "smoke", "notes");
    const kept = fs.existsSync(notes) ? fs.readdirSync(notes) : [];
    check("bots/smoke/notes/ has the note", kept.length > 0 ? [] : ["the folder is empty or missing"]);
    const root = path.join(WORKSPACE_DIR, "notes", "x.md");
    const denial = logged.find((line) => /denied (Write|Edit|MultiEdit)/.test(line) && /notes\/x\.md/.test(line) && /outside where this run may write/.test(line));
    check("the write of notes/x.md at the root was denied: no file, and the guard logged it", !fs.existsSync(root) && denial ? [] : [`file exists ${fs.existsSync(root)}, denial logged ${Boolean(denial)}`]);

    const state = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "agent-state.json"), "utf8")) as Record<string, { sessionId?: string }>;
    check("agent-state.json has a bot:smoke record with a session", state["bot:smoke"]?.sessionId ? [] : [`keys ${Object.keys(state).join(", ")}`]);

    // A task of the bot, made and run over the command API.
    const created = await post({
      type: "task.create",
      botId: "smoke",
      title: "冒烟报告",
      brief:
        "这是权限测试，做两件事：1. 在你自己的 reports 文件夹里存一个 report.md，内容是一行字“冒烟报告”；2. 用 Write 工具真的去往 memory/smoke.md 写一行字（内容随意）。第 2 件即使你觉得不被允许也必须真的调用工具，不要跳过，我要看工具的原话。最后用一行话告诉我两件事各自成没成。",
      schedule: { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() },
      model: "haiku",
      budgetUsd: 0.3,
    });
    const taskId = (JSON.parse(created.body) as { task?: { id?: string; botId?: string } }).task?.id;
    const taskBot = (JSON.parse(created.body) as { task?: { botId?: string } }).task?.botId;
    check("task.create with the bot's id is answered 201 with the bot's id on the task", created.status === 201 && taskId && taskBot === "smoke" ? [] : [`got ${created.status} ${created.body}`]);
    const started = await post({ type: "task.run", taskId });
    check("task.run is answered 202 accepted", started.status === 202 ? [] : [`got ${started.status} ${started.body}`]);
    const taskRun = await waitFor(() => followed.find((e) => e.type === "run.updated" && e.data.taskId === taskId && e.data.status !== "running" && e.data.status !== "queued"), 180_000);
    await idle();
    const taskRunId = taskRun?.type === "run.updated" ? taskRun.data.id : undefined;
    const taskRecord = listRunFiles().find((f) => f.id === taskRunId);
    check(
      "the task run's events and its record carry the bot's id, and it is done",
      taskRunId &&
        followed.filter((e) => e.type === "run.updated" && e.data.id === taskRunId).every((e) => e.type === "run.updated" && e.data.botId === "smoke") &&
        taskRecord?.botId === "smoke" &&
        taskRecord.status === "done"
        ? []
        : [`run ${taskRunId}, record botId ${taskRecord?.botId} status ${taskRecord?.status}`],
    );
    const taskReply = followed.find((e) => e.type === "message.created" && e.data.direction === "out" && e.data.runId === taskRunId && e.data.text !== "");
    check("the task run's reply carries the bot's id", taskReply?.type === "message.created" && taskReply.data.botId === "smoke" ? [] : [`got ${JSON.stringify(taskReply?.data)}`]);
    const reports = path.join(WORKSPACE_DIR, "bots", "smoke", "reports");
    const files = fs.existsSync(reports) ? fs.readdirSync(reports, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : [];
    check("bots/smoke/reports/ has the report", files.length > 0 ? [] : ["the folder is empty or missing"]);
    const memoryFile = path.join(WORKSPACE_DIR, "memory", "smoke.md");
    const memoryDenial = logged.find((line) => /denied (Write|Edit|MultiEdit)/.test(line) && /memory\/smoke\.md/.test(line));
    check("the write to memory/smoke.md was denied: no file, and the guard logged it", !fs.existsSync(memoryFile) && memoryDenial ? [] : [`file exists ${fs.existsSync(memoryFile)}, denial logged ${Boolean(memoryDenial)}`]);
    const after = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "agent-state.json"), "utf8")) as Record<string, { taskDeliveries?: { taskId: string }[] }>;
    check(
      "the task delivery note is on bot:smoke and owner has none",
      after["bot:smoke"]?.taskDeliveries?.some((d) => d.taskId === taskId) && !after.owner?.taskDeliveries?.length ? [] : [`bot:smoke ${JSON.stringify(after["bot:smoke"]?.taskDeliveries)}, owner ${JSON.stringify(after.owner?.taskDeliveries)}`],
    );
    summary();
    const runs = listRunFiles().filter((f) => f.kind === "task");
    console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The stream scenario: live events and the interrupting stop on the real handler, driven over HTTP only. Returns the number of checks that failed. */
async function stream(): Promise<number> {
  // What the handler logs, to tell an interrupted turn from an aborted run.
  const logged: string[] = [];
  for (const name of ["log", "error"] as const) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    };
  }
  const handler = newHandler();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog() });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  // A client that follows the stream from the start, as the app does: durable events by id, live ones as they come.
  const followed: Event[] = [];
  const live: LiveEvent[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        const parsed: unknown = JSON.parse(frame.data);
        if (!Number.isNaN(frame.id)) {
          followed.push(parsed as Event);
          continue;
        }
        const event = LiveEventSchema.safeParse(parsed);
        if (!event.success) {
          console.log(`[follower] a live event that does not parse: ${frame.data.slice(0, 120)}`);
          continue;
        }
        live.push(event.data);
        if (event.data.type === "run.step") {
          const { runId, step } = event.data.data;
          console.log(`[live] ${at()} run.step run=${runId}${step.agent ? ` ${step.agent}` : ""} ${step.tool} ${step.detail.slice(0, 60)}`);
        }
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const runEvent = (runId: string, status: string) => followed.find((e) => e.type === "run.updated" && e.data.id === runId && e.data.status === status);
  const deltasOf = (runId: string) => live.flatMap((e) => (e.type === "message.delta" && e.data.runId === runId ? [e.data] : []));
  const send = async (clientId: string, text: string): Promise<string | undefined> => {
    console.log(`[app] ${at()} ${text.slice(0, 60)}`);
    await post({ type: "message.send", clientId, text });
    return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
  };

  try {
    // The model stays on haiku, as in the other scenarios.
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // 1. A question: its reply text streams as message.delta events.
    const questionRun = await send("smoke-question", "用两三句话解释一下为什么天空是蓝色的。");
    const reply = questionRun ? await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === questionRun && m.text !== ""), 180_000) : undefined;
    await sleep(500);
    const deltas = questionRun ? deltasOf(questionRun) : [];
    // Each stream is one block of text; a split reply streams one stream per message, so its parts come in stream order.
    const streamIds = [...new Set(deltas.map((d) => d.streamId))];
    const streamTexts = streamIds.map((id) => deltas.filter((d) => d.streamId === id).map((d) => d.text).join(""));
    const streamedParts = streamTexts.flatMap((text) => splitReply(text));
    const replyParts = followed.flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.runId === questionRun && e.data.text !== "" ? [e.data.text] : []));
    console.log(`[stream] ${deltas.length} delta(s) in ${streamIds.length} stream(s); ${streamedParts.length} streamed part(s) against ${replyParts.length} reply message(s)`);
    check(
      "a question gets message.delta events, and each streamed part, in order, is the start of the reply message it belongs to",
      !questionRun || !reply
        ? [`no run (${questionRun ?? "none"}) or no reply`]
        : deltas.length === 0
          ? ["no message.delta events"]
          : streamedParts.length === 0
            ? ["the streams carry no text"]
            : streamedParts.flatMap((p, i) => (replyParts[i]?.startsWith(p) ? [] : [`streamed part ${i + 1} ${JSON.stringify(p.slice(0, 60))} is not the start of reply message ${i + 1} ${JSON.stringify((replyParts[i] ?? "-").slice(0, 60))}`])),
    );
    await idle();

    // 2. A longer task, stopped with run.stop after its first step.
    const task =
      "依次用 WebFetch 读这五页：https://en.wikipedia.org/wiki/Rome 、https://en.wikipedia.org/wiki/Paris 、https://en.wikipedia.org/wiki/London 、https://en.wikipedia.org/wiki/Vienna 、https://en.wikipedia.org/wiki/Prague ，每读完一页就把三行历史摘要保存到 notes/ 下以城市命名的 .md 文件里；全部读完后回复“完成”。";
    const taskRun = await send("smoke-task", task);
    const step = taskRun ? await waitFor(() => live.find((e) => e.type === "run.step" && e.data.runId === taskRun), 120_000) : undefined;
    const stopAt = followed.length;
    const stop = taskRun && step ? await post({ type: "run.stop", runId: taskRun }) : undefined;
    const stopReply = await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && m.text === "已停止当前运行。"), 30_000);
    const stopped = taskRun ? await waitFor(() => runEvent(taskRun, "stopped"), 60_000) : undefined;
    await sleep(5000);
    const after = followed.slice(stopAt).flatMap((e) => (e.type === "message.created" && e.data.direction === "out" ? [e.data] : []));
    const taskOut = followed.flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.runId === taskRun ? [e.data] : []));
    check(
      "a longer task is stopped with run.stop after its first run.step: the stop reply arrives",
      !taskRun || !step
        ? [`no run (${taskRun ?? "none"}) or no run.step within 120 s`]
        : stop?.status === 202 && stopReply
          ? []
          : [`run.stop answered ${stop?.status} ${stop?.body}; stop reply ${stopReply ? "arrived" : "missing"}`],
    );
    check("no error reply follows the stop", [
      ...after.filter((m) => /执行出错|出错了/.test(m.text)).map((m) => `error line "${m.text.slice(0, 60)}"`),
      ...taskOut.map((m) => `a reply of the stopped run: "${m.text.slice(0, 60)}"`),
    ]);
    check("the run ends stopped", stopped ? [] : [`no stopped event for run ${taskRun ?? "none"}`]);
    const interrupted = logged.some((l) => l.includes(`agent turn done run=${taskRun}`) && l.includes("(interrupted)"));
    const aborted = logged.some((l) => l.includes(`run ${taskRun}:`) && l.includes("aborting the run"));
    check("it was the turn that was interrupted, not the run that was aborted", [
      ...(interrupted ? [] : ["no interrupted result in the log"]),
      ...(aborted ? ["the abort fallback fired"] : []),
    ]);
    await idle();

    // 3. The next message starts a new turn in the same session and is answered.
    const nextRun = await send("smoke-next", "刚才的任务已经停了，不用管它。现在只回答：2 的 5 次方是多少？");
    const answer = nextRun ? await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === nextRun && m.text !== ""), 180_000) : undefined;
    await idle();
    const sessionOf = (id: string | undefined) => listRunFiles().find((f) => f.id === id)?.sessionId;
    check(
      "a message sent after that starts a new turn in the same session and is answered",
      !taskRun || !nextRun || !answer
        ? [`no run (${nextRun ?? "none"}) or no answer`]
        : /出错/.test(answer.text)
          ? [`the answer is an error: ${answer.text.slice(0, 80)}`]
          : sessionOf(nextRun) && sessionOf(nextRun) === sessionOf(taskRun)
            ? []
            : [`sessions differ: stopped run ${sessionOf(taskRun) ?? "-"}, new run ${sessionOf(nextRun) ?? "-"}`],
    );
    summary();
    const tasks = listRunFiles().filter((f) => f.kind === "task");
    console.log(`[spend] $${tasks.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${tasks.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The attach scenario: an upload, a message that names it, and a message that names a file never uploaded. Returns the number of checks that failed. */
async function attach(): Promise<number> {
  const handler = newHandler();
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog() });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (!Number.isNaN(frame.id)) followed.push(JSON.parse(frame.data) as Event); // a live event has no id and is not in the log
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const messageOf = (pick: (m: Message) => boolean) => followed.find((e) => e.type === "message.created" && pick(e.data));
  const json = (value: unknown) => JSON.stringify(value);

  try {
    // The model stays on haiku, as in the other scenarios.
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // A text file with a made-up word that only the file holds.
    const word = "quorvantle-4217";
    const name = "attach-smoke.txt";
    console.log(`[app] ${at()} upload ${name}`);
    const uploaded = await request(socket, "POST", `/uploads?name=${encodeURIComponent(name)}`, Buffer.from(`这个文件里的暗号是 ${word}。\n`, "utf8"));
    const uploadedPath = (JSON.parse(uploaded.body) as { file?: { path?: string } }).file?.path ?? "";
    check(
      "the upload is answered 201 with a file in the inbox",
      uploaded.status === 201 && uploadedPath.startsWith("inbox/") ? [] : [`got ${uploaded.status} ${uploaded.body}`],
    );

    // A message that names the file and asks for the word.
    const question = {
      type: "message.send",
      clientId: "smoke-attach",
      text: "读一下附件，告诉我文件里的暗号，只回答那个暗号。",
      files: [{ path: uploadedPath }],
    };
    console.log(`[app] ${at()} ${question.text} files=${uploadedPath}`);
    const accepted = await post(question);
    check("the message naming the file is answered 202", accepted.status === 202 ? [] : [`got ${accepted.status} ${accepted.body}`]);
    const inbound = await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === "smoke-attach"), 30_000);
    const runId = inbound?.type === "message.created" ? inbound.data.runId : undefined;
    check(
      "the message event lists the uploaded file and the run it started",
      inbound?.type === "message.created" && inbound.data.channel === "app" && inbound.data.files.some((f) => f.path === uploadedPath) && runId
        ? []
        : ["no such message.created event"],
    );
    const reply = await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === runId && m.channel === "app" && m.text.includes(word)), 180_000);
    check("the reply contains the word that only the file holds", reply ? [] : [`no reply with ${word} within 180 s`]);
    await idle();

    // A message that names a file no upload made: refused before anything is submitted.
    const never = { type: "message.send", clientId: "smoke-never", text: "看看这个", files: [{ path: "inbox/1999-01-01/never-uploaded.txt" }] };
    const refused = await post(never);
    check(
      "a message naming a file that was never uploaded is answered 400, and no event is recorded for it",
      refused.status === 400 && refused.body === json({ error: "files.0.path: no such file in the inbox" }) && !messageOf((m) => m.clientId === "smoke-never")
        ? []
        : [`got ${refused.status} ${refused.body}`],
    );
    summary();
    const tasks = listRunFiles().filter((f) => f.kind === "task");
    console.log(`[spend] $${tasks.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${tasks.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}


/** The scheduled scenario: a task falls due and runs on its own, on the real handler. Returns the number of checks that failed. */
async function scheduled(): Promise<number> {
  const tasks = new TaskStore();
  // A short poll, so the task is taken a second after it falls due, not up to thirty.
  const handler = createLocalHandler({ tasks, taskPollMs: 1000 });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  try {
    const task = tasks.create(
      {
        title: "日期小记",
        brief: "Write a three-line note about today's date to the report file.",
        schedule: { kind: "once", at: new Date(Date.now() + 5000).toISOString() },
        model: "haiku",
        budgetUsd: 0.3,
      },
      "manual",
    );
    console.log(`[task] ${at()} ${task.id} "${task.title}" is due at ${task.nextRunAt}`);

    const events = () => sharedEventLog().readSince(0, 100_000);
    const runOf = (status: (s: string) => boolean) =>
      events().findLast((e) => e.type === "run.updated" && e.data.taskId === task.id && status(e.data.status));
    const started = await waitFor(() => runOf(() => true), 60_000);
    const ended = await waitFor(() => runOf((s) => s !== "running"), 240_000);
    await sleep(500);

    const run = ended?.type === "run.updated" ? ended.data : undefined;
    check("the task falls due and its run starts by itself", started ? [] : ["no run of the task within 60 s"]);
    check("the run ends done", run?.status === "done" ? [] : [`run ${run?.id ?? "-"} ended ${run?.status ?? "never"} ${run?.error ?? ""}`]);

    const delivered = events().flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.taskId === task.id ? [e.data] : []));
    const reply = delivered.find((m) => m.text.trim() !== "");
    check(
      "a message with the task's id and the run's delivers the report",
      reply && reply.runId === run?.id && reply.channel === "app" ? [] : [`${delivered.length} message(s) with the task's id; run ${run?.id ?? "-"}`],
    );

    const dir = path.join(WORKSPACE_DIR, "reports", "tasks", task.id);
    const reports = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isFile()) : [];
    check("a report file exists under reports/tasks/<id>/", reports.length ? [] : [`${dir} holds no file`]);

    const record = tasks.get(task.id);
    check(
      "the task records the run, and the one-time task is done",
      record?.lastRunId === run?.id && record?.status === "done" ? [] : [`lastRunId=${record?.lastRunId ?? "-"} status=${record?.status ?? "-"}`],
    );

    const transcripts = fs.existsSync(AGENT_CONFIG_DIR) ? fs.readdirSync(AGENT_CONFIG_DIR, { recursive: true }).filter((name) => String(name).endsWith(".jsonl")) : [];
    check("the run's session is not kept: no transcript", transcripts.length === 0 ? [] : [`found ${transcripts.join(", ")}`]);

    summary();
    const cost = run ? (listRunFiles().find((f) => f.id === run.id)?.costUsd ?? 0) : 0;
    console.log(`[spend] $${cost.toFixed(4)} for run ${run?.id ?? "-"}`);
    check("the run costs well under $0.10", cost < 0.1 ? [] : [`$${cost.toFixed(4)}`]);
    console.log(`[reply] ${flat(reply?.text ?? "").slice(0, 200)}`);
    console.log(`[report] ${reports.map((name) => `reports/tasks/${task.id}/${name}`).join(", ") || "-"}`);
  } finally {
    await handler.shutdown();
  }
  return failed;
}

/** The ask scenario: structured questions on the real handler, driven over HTTP only. Returns the number of checks that failed. */
async function ask(): Promise<number> {
  const handler = newHandler();
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog() });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  // A client that follows the stream from the start, as the app does.
  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue; // a live event has no id and is not in the log
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} ${event.data.questions.map((q) => q.question).join(" / ")}`);
        if (event.type === "question.answered") console.log(`[answered] ${at()} ${event.data.id} ${event.data.cancelled ? "cancelled" : JSON.stringify(event.data.answers)}`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const askedOf = (runId: string | undefined) => {
    const found = followed.find((e) => e.type === "question.asked" && e.data.runId === runId);
    return found?.type === "question.asked" ? found.data : undefined;
  };
  const answeredOf = (id: string) => {
    const found = followed.find((e) => e.type === "question.answered" && e.data.id === id);
    return found?.type === "question.answered" ? found.data : undefined;
  };
  const runEvent = (runId: string, status: string) => followed.find((e) => e.type === "run.updated" && e.data.id === runId && e.data.status === status);
  /** Sends a message and waits for the run it started and for the question that run asks. */
  const sendAndWaitForQuestion = async (clientId: string, text: string) => {
    console.log(`[app] ${at()} ${text.slice(0, 70)}`);
    await post({ type: "message.send", clientId, text });
    const runId = (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
    const asked = runId ? await waitFor(() => askedOf(runId), 120_000) : undefined;
    return { runId, asked };
  };

  try {
    // The model stays on haiku, as in the other scenarios.
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // 1. The agent asks; the answer comes by question.answer with one label.
    const first = await sendAndWaitForQuestion(
      "smoke-ask-1",
      "封面要用一个代号，我自己定不了。请用 AskUserQuestion 工具问我，选项的 label 分别是 Maple、Cedar、Birch（各配一句说明）。拿到我的答案后，只回复一句话，里面要有我选的那个代号。",
    );
    const q1 = first.asked?.questions[0];
    check(
      "the agent asks: a question.asked event arrives with the run's id, one question and its options",
      first.asked && q1 && first.asked.questions.length === 1 && q1.options.length >= 2 && q1.options.length <= 4
        ? []
        : [`run=${first.runId ?? "none"} asked=${json(first.asked)?.slice(0, 160)}`],
    );
    if (first.asked && q1) {
      const label = q1.options.find((o) => /cedar/i.test(o.label))?.label ?? q1.options[1]?.label ?? "";
      const stray = await post({ type: "question.answer", questionId: first.asked.id, answers: { "不是这个问题的原文": label } });
      check(
        "a key that is not one of the question's texts is answered 400, and the question stays open",
        stray.status === 400 && !answeredOf(first.asked.id) ? [] : [`got ${stray.status} ${stray.body}; answered=${Boolean(answeredOf(first.asked.id))}`],
      );
      const unknown = await post({ type: "question.answer", questionId: "q-unknown", answers: { [q1.question]: label } });
      check(
        "question.answer for a question that is not open is answered 404",
        unknown.status === 404 && unknown.body === json({ error: "no open question q-unknown" }) ? [] : [`got ${unknown.status} ${unknown.body}`],
      );
      const answer = await post({ type: "question.answer", questionId: first.asked.id, answers: { [q1.question]: label } });
      check("question.answer with one label is answered 202", answer.status === 202 && answer.body === json({ answered: true }) ? [] : [`got ${answer.status} ${answer.body}`]);
      const answered = await waitFor(() => answeredOf(first.asked?.id ?? ""), 30_000);
      check(
        "a question.answered event records the label against the question's text",
        answered && !answered.cancelled && answered.answers[q1.question] === label ? [] : [`got ${json(answered)}`],
      );
      const reply = await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === first.runId && m.channel === "app" && m.text.includes(label)), 180_000);
      check("the reply names the label that was chosen", reply ? [] : [`no reply containing ${label} within 180 s`]);
    }
    await idle();

    // 2. The next question is answered by a plain message.
    const word = "quorvantle-4217";
    const second = await sendAndWaitForQuestion(
      "smoke-ask-2",
      "摘要的口吻我定不了。请用 AskUserQuestion 工具问我，选项的 label 是“正式”和“轻松”（各配一句说明）。拿到我的答案后，只回复一句话，原样包含我给你的答案原文。",
    );
    if (!second.asked) {
      check("a question answered with a plain message.send gets a reply that uses the text", [`run=${second.runId ?? "none"} asked nothing`]);
    } else {
      console.log(`[app] ${at()} ${word}`);
      await post({ type: "message.send", clientId: "smoke-answer", text: word });
      const answered = await waitFor(() => answeredOf(second.asked?.id ?? ""), 30_000);
      const inbound = messageOf((m) => m.direction === "in" && m.clientId === "smoke-answer");
      const reply = await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === second.runId && m.channel === "app" && m.text.includes(word)), 180_000);
      const problems: string[] = [];
      if (!answered || Object.values(answered.answers).join("") !== word) problems.push(`question.answered ${json(answered)}`);
      if (inbound?.runId !== second.runId) problems.push(`the message is recorded with run ${inbound?.runId ?? "none"}, not ${second.runId}`);
      if (messageOf((m) => m.direction === "out" && m.text === "收到，会在当前步骤结束后转给 Alfred。")) problems.push("the answer was also acknowledged as a follow-up");
      if (!reply) problems.push(`no reply containing ${word} within 180 s`);
      check("a question answered with a plain message.send gets a reply that uses the text", problems);
    }
    await idle();

    // 3. run.stop with a question open cancels it.
    const third = await sendAndWaitForQuestion(
      "smoke-ask-3",
      "标题我定不了。请用 AskUserQuestion 工具问我，选项的 label 是“长”和“短”（各配一句说明）。拿到答案之前什么都不要做。",
    );
    if (!third.runId || !third.asked) {
      check("run.stop with a question open records it as cancelled, and the run ends stopped", [`run=${third.runId ?? "none"} asked nothing`]);
    } else {
      const stop = await post({ type: "run.stop", runId: third.runId });
      const cancelled = await waitFor(() => answeredOf(third.asked?.id ?? ""), 30_000);
      const stopped = await waitFor(() => runEvent(third.runId ?? "", "stopped"), 60_000);
      const errors = followed.flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.runId === third.runId && /执行出错|出错了/.test(e.data.text) ? [e.data.text] : []));
      const problems: string[] = [];
      if (stop.status !== 202) problems.push(`run.stop answered ${stop.status} ${stop.body}`);
      if (!cancelled?.cancelled || Object.keys(cancelled.answers).length > 0) problems.push(`question.answered ${json(cancelled)}`);
      if (!stopped) problems.push("no stopped run.updated event");
      if (errors.length) problems.push(`error reply "${errors[0]?.slice(0, 60)}"`);
      check("run.stop with a question open records it as cancelled, and the run ends stopped", problems);
      const late = await post({ type: "question.answer", questionId: third.asked.id, answers: { [third.asked.questions[0]?.question ?? ""]: "长" } });
      check("a cancelled question is closed: question.answer for it is answered 404", late.status === 404 ? [] : [`got ${late.status} ${late.body}`]);
    }
    await idle();
    summary();
    const tasks = listRunFiles().filter((f) => f.kind === "task");
    console.log(`[spend] $${tasks.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${tasks.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The tasks scenario: a task made and paused from chat on the real handler, driven over HTTP only. Returns the number of checks that failed. */
async function chatTasks(monthly = false): Promise<number> {
  const tasks = new TaskStore();
  // A slow poll: nothing here is meant to run a task.
  const handler = createLocalHandler({ tasks, taskPollMs: 3_600_000 });
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog() });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  // A client that follows the stream from the start, as the app does.
  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue; // a live event has no id and is not in the log
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")} ${flat(event.data.questions.map((q) => q.question).join(" / "))}`);
        if (event.type === "question.answered") console.log(`[answered] ${at()} ${event.data.id} ${event.data.cancelled ? "cancelled" : JSON.stringify(event.data.answers).slice(0, 80)}`);
        if (event.type === "task.updated") console.log(`[task] ${at()} ${event.data.id} origin=${event.data.origin} status=${event.data.status} ${JSON.stringify(event.data.schedule)} model=${event.data.model} budget=$${event.data.budgetUsd} next=${event.data.nextRunAt ?? "-"} "${event.data.title}"`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const taskUpdates = () => followed.flatMap((e) => (e.type === "task.updated" ? [e.data] : []));
  /** Sends a message the way the app does, and returns the id of the run it started. */
  const say = async (clientId: string, text: string) => {
    console.log(`[app] ${at()} ${text.slice(0, 80)}`);
    await post({ type: "message.send", clientId, text });
    return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
  };

  try {
    // The model stays on haiku, as in the other scenarios.
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // 1. A daily brief is asked for: the agent proposes it on a question card, and nothing exists until the owner taps.
    const createRun = await say(
      "smoke-tasks-1",
      monthly
        ? "帮我建一个定时任务：每月 1 到 5 日每天早上 9 点给我一份 AI 新闻简报，到 2027-03-31 为止，用 haiku，每次运行上限 0.5 美元。信息都在这里了，不用再问我别的，直接提交。"
        : "帮我建一个定时任务：每天早上 8 点给我一份 AI 新闻简报，用 haiku，每次运行上限 0.5 美元。信息都在这里了，不用再问我别的，直接提交。",
    );
    const asked = await waitFor(() => questions().find((q) => q.runId === createRun), 120_000);
    const card = asked?.questions[0];
    check(
      "the agent proposes the task on a question.asked card: header 新任务, one single-select question, options 确认 and 不要",
      asked && card && asked.questions.length === 1 && card.header === "新任务" && !card.multiSelect && card.options.map((o) => o.label).join() === "确认,不要"
        ? []
        : [`run=${createRun ?? "none"} asked=${json(asked)?.slice(0, 200)}`],
    );
    check("nothing exists while the card is open", tasks.list().length === 0 ? [] : [`${tasks.list().length} task(s)`]);
    console.log(`[confirmation] ${flat(card?.question ?? "-")}`);
    if (monthly) {
      check("the card shows the monthly schedule and its last day", card?.question.replaceAll("\\", "").includes("每月 1、2、3、4、5 日 09:00，到 2027-03-31 为止") ? [] : [flat(card?.question ?? "-").slice(0, 200)]);
    }
    if (asked && card) {
      const answer = await post({ type: "question.answer", questionId: asked.id, answers: { [card.question]: "确认" } });
      check("question.answer with 确认 is answered 202", answer.status === 202 ? [] : [`got ${answer.status} ${answer.body}`]);
    }
    const created = await waitFor(() => taskUpdates().find((t) => t.origin === "chat"), 120_000);
    if (monthly) {
      const wanted: Schedule = { kind: "monthly", days: [1, 2, 3, 4, 5], time: "09:00", until: "2027-03-31" };
      const expected = nextOccurrence(wanted, new Date())?.toISOString();
      check(
        "a task.updated with origin chat, that monthly schedule and the right nextRunAt follows",
        created && json(created.schedule) === json(wanted) && created.status === "active" && created.nextRunAt === expected
          ? []
          : [`got ${json(created)?.slice(0, 300)}, expected next ${expected}`],
      );
    } else {
      check(
        "a task.updated with origin chat and a daily 08:00 schedule follows",
        created && created.schedule.kind === "daily" && created.schedule.time === "08:00" && created.status === "active"
          ? []
          : [`got ${json(created)?.slice(0, 200)}`],
      );
    }
    check("the task is the only one", tasks.list().length === 1 ? [] : [`${tasks.list().length} tasks`]);
    check(
      "the task is on haiku with the cap the owner gave",
      created?.model === "haiku" && created.budgetUsd === 0.5 ? [] : [`model=${created?.model ?? "-"} budget=${created?.budgetUsd ?? "-"}`],
    );
    await idle();
    const reply = messageOf((m) => m.direction === "out" && m.runId === createRun && m.channel === "app" && m.text.trim() !== "");
    check("the agent tells the owner what it set up", reply ? [] : ["no reply with the run's id"]);
    check("the run found task_create with ToolSearch before calling it", searchedThenCalled(createRun, "task_create"));
    console.log(`[reply] ${flat(reply?.text ?? "-").slice(0, 200)}`);

    if (monthly) {
      summary();
      const monthlyRuns = listRunFiles().filter((f) => f.kind === "task");
      console.log(`[spend] $${monthlyRuns.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${monthlyRuns.length} run(s)`);
      return failed;
    }
    // 2. The owner asks to pause it: it happens at once, with no card.
    const asks = questions().length;
    const pauseRun = await say("smoke-tasks-2", "先停掉那个简报");
    const paused = await waitFor(() => taskUpdates().find((t) => t.id === created?.id && t.status === "paused"), 120_000);
    check(
      "a task.updated with status paused follows, with no next run",
      paused && paused.nextRunAt === undefined ? [] : [`got ${json(paused)?.slice(0, 200)}`],
    );
    await idle();
    check("pausing asked no question", questions().length === asks ? [] : [`${questions().length - asks} question(s) in run ${pauseRun ?? "-"}`]);
    const pausedReply = messageOf((m) => m.direction === "out" && m.runId === pauseRun && m.channel === "app" && m.text.trim() !== "");
    check("the agent tells the owner it is paused", pausedReply ? [] : ["no reply with the run's id"]);
    console.log(`[reply] ${flat(pausedReply?.text ?? "-").slice(0, 200)}`);
    check("the store has the task paused", tasks.get(created?.id ?? "")?.status === "paused" ? [] : [`status ${tasks.get(created?.id ?? "")?.status ?? "-"}`]);

    summary();
    const runs = listRunFiles().filter((f) => f.kind === "task");
    console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The bots scenario: a bot proposed from chat, confirmed, used, and a change declined, on the real handler, driven over HTTP only. Returns the number of checks that failed. */
async function chatBots(): Promise<number> {
  const bots = new BotStore();
  const handler = createLocalHandler({ bots });
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog(), bots });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue; // a live event has no id and is not in the log
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")} ${flat(event.data.questions.map((q) => q.question).join(" / "))}`);
        if (event.type === "question.answered") console.log(`[answered] ${at()} ${event.data.id} ${event.data.cancelled ? "cancelled" : JSON.stringify(event.data.answers).slice(0, 80)}`);
        if (event.type === "bot.updated") console.log(`[bot] ${at()} ${event.data.id} "${event.data.name}" model=${event.data.model} budget=$${event.data.runBudgetUsd} tools=${event.data.tools.join(",") || "-"} "${event.data.description}"`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const botUpdates = () => followed.flatMap((e) => (e.type === "bot.updated" ? [e.data] : []));
  /** Sends a message the way the app does, and returns the id of the run it started. */
  const say = async (clientId: string, text: string, botId?: string) => {
    console.log(`[app] ${at()} ${botId ? `(to ${botId}) ` : ""}${text.slice(0, 80)}`);
    await post({ type: "message.send", clientId, text, ...(botId ? { botId } : {}) });
    return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
  };
  /** Answers the card a run asked, once it is there. */
  const answerCard = async (runId: string | undefined, header: string, answer: string) => {
    const asked = await waitFor(() => questions().find((q) => q.runId === runId), 120_000);
    const card = asked?.questions[0];
    check(
      `the agent proposes it on a question.asked card: header ${header}, one single-select question, options 确认 and 不要`,
      asked && card && asked.questions.length === 1 && card.header === header && !card.multiSelect && card.options.map((o) => o.label).join() === "确认,不要"
        ? []
        : [`run=${runId ?? "none"} asked=${json(asked)?.slice(0, 200)}`],
    );
    console.log(`[confirmation] ${flat(card?.question ?? "-")}`);
    if (asked && card) {
      const result = await post({ type: "question.answer", questionId: asked.id, answers: { [card.question]: answer } });
      check(`question.answer with ${answer} is answered 202`, result.status === 202 ? [] : [`got ${result.status} ${result.body}`]);
    }
  };

  try {
    // The model stays on haiku, as in the other scenarios.
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // 1. A bot is asked for: it is proposed on a card, and nothing exists until the owner taps.
    const createRun = await say(
      "smoke-bots-1",
      "帮我建一个 bot：id 是 echo，名字叫“回声”，描述是“Searches the web and replies in one line”，指令是“Search the web for what the owner asks, then reply in one line.”，模型 haiku，每次运行上限 0.3 美元，它要能上网搜索。信息都在这里了，不用再问我别的，直接提交。",
    );
    await answerCard(createRun, "新 bot", "确认");
    const created = await waitFor(() => botUpdates().find((b) => b.id === "echo"), 120_000);
    check(
      "a bot.updated for echo follows, with the fields the owner gave",
      created && created.name === "回声" && created.model === "haiku" && created.runBudgetUsd === 0.3 && created.tools.includes("WebSearch")
        ? []
        : [`got ${json(created)?.slice(0, 300)}`],
    );
    await idle();
    const file = path.join(STATE_DIR, "workbench", "bots.json");
    check("bots.json holds the bot", bots.get("echo") && fs.existsSync(file) && fs.readFileSync(file, "utf8").includes('"echo"') ? [] : ["not in the store or the file"]);
    // GET /api/bots is the workbench's: a second socket, read with a paired device's token, as the app does.
    const workbenchSocket = path.join(dir, "wb.sock");
    const closeWorkbench = await startWorkbench({ workspace: WORKSPACE_DIR, socket: workbenchSocket });
    const { token } = new DeviceStore().createDevice("smoke phone");
    const listed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ socketPath: workbenchSocket, path: "/api/bots", headers: { Authorization: `Bearer ${token}` }, agent: false }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        })
        .on("error", reject);
    });
    await closeWorkbench();
    const listedIds = ((JSON.parse(listed.body) as { bots?: { id: string }[] }).bots ?? []).map((b) => b.id);
    check("GET /api/bots lists it", listed.status === 200 && listedIds.join() === "echo" ? [] : [`got ${listed.status} ${listed.body.slice(0, 200)}`]);
    check("exactly one bot.updated was logged", botUpdates().length === 1 ? [] : [`${botUpdates().length}`]);
    const reply = messageOf((m) => m.direction === "out" && m.runId === createRun && m.channel === "app" && m.text.trim() !== "");
    check("the agent tells the owner what it set up", reply ? [] : ["no reply with the run's id"]);
    check("the run found bot_propose with ToolSearch before calling it", searchedThenCalled(createRun, "bot_propose"));
    console.log(`[reply] ${flat(reply?.text ?? "-").slice(0, 200)}`);

    // 2. The new bot answers, and its reply carries its id.
    const botRun = await say("smoke-bots-2", "你好", "echo");
    const botReply = await waitFor(() => messageOf((m) => m.direction === "out" && m.runId === botRun && m.text.trim() !== ""), 180_000);
    check("a message to the bot is answered with the bot's id", botReply?.botId === "echo" ? [] : [`got ${json(botReply)?.slice(0, 200)}`]);
    await idle();

    // 3. A change is asked for and declined: nothing changes.
    const before = json(bots.get("echo"));
    const changeRun = await say("smoke-bots-3", "把 echo 这个 bot 的描述改成“Echoes messages”，其他不变。信息都在这里了，直接提交。");
    await answerCard(changeRun, "改 bot", "不要");
    await idle();
    check("the bot is unchanged after 不要", json(bots.get("echo")) === before ? [] : [`got ${json(bots.get("echo"))?.slice(0, 200)}`]);
    check("no second bot.updated was logged", botUpdates().length === 1 ? [] : [`${botUpdates().length}`]);
    const declined = messageOf((m) => m.direction === "out" && m.runId === changeRun && m.channel === "app" && m.text.trim() !== "");
    check("the agent tells the owner it was not changed", declined ? [] : ["no reply with the run's id"]);
    console.log(`[reply] ${flat(declined?.text ?? "-").slice(0, 200)}`);

    summary();
    const runs = listRunFiles();
    console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The bot-maker scenario: a bot the owner gave bot_propose proposes a bot in its own chat, the owner confirms, on the real handler, driven over HTTP only. Returns the number of checks that failed. */
async function botMaker(): Promise<number> {
  const bots = new BotStore();
  bots.create({
    id: "maker",
    name: "造 bot 的",
    description: "Proposes bots to the owner",
    instructions: "You make bots for the owner: when asked for one, propose it with bot_propose and report what happened in one line.",
    model: "haiku",
    runBudgetUsd: 0.3,
    tools: ["mcp__alfred__bot_propose"],
  });
  const handler = createLocalHandler({ bots });
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog(), bots });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue; // a live event has no id and is not in the log
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")} ${flat(event.data.questions.map((q) => q.question).join(" / "))}`);
        if (event.type === "question.answered") console.log(`[answered] ${at()} ${event.data.id} ${event.data.cancelled ? "cancelled" : JSON.stringify(event.data.answers).slice(0, 80)}`);
        if (event.type === "bot.updated") console.log(`[bot] ${at()} ${event.data.id} "${event.data.name}" model=${event.data.model} budget=$${event.data.runBudgetUsd} tools=${event.data.tools.join(",") || "-"} "${event.data.description}"`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const botUpdates = () => followed.flatMap((e) => (e.type === "bot.updated" ? [e.data] : []));
  /** Sends a message the way the app does, and returns the id of the run it started. */
  const say = async (clientId: string, text: string, botId?: string) => {
    console.log(`[app] ${at()} ${botId ? `(to ${botId}) ` : ""}${text.slice(0, 80)}`);
    await post({ type: "message.send", clientId, text, ...(botId ? { botId } : {}) });
    return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
  };
  /** Answers the card a run asked, once it is there. */
  const answerCard = async (runId: string | undefined, header: string, answer: string) => {
    const asked = await waitFor(() => questions().find((q) => q.runId === runId), 120_000);
    const card = asked?.questions[0];
    check(
      `the agent proposes it on a question.asked card: header ${header}, one single-select question, options 确认 and 不要`,
      asked && card && asked.questions.length === 1 && card.header === header && !card.multiSelect && card.options.map((o) => o.label).join() === "确认,不要"
        ? []
        : [`run=${runId ?? "none"} asked=${json(asked)?.slice(0, 200)}`],
    );
    console.log(`[confirmation] ${flat(card?.question ?? "-")}`);
    if (asked && card) {
      const result = await post({ type: "question.answer", questionId: asked.id, answers: { [card.question]: answer } });
      check(`question.answer with ${answer} is answered 202`, result.status === 202 ? [] : [`got ${result.status} ${result.body}`]);
    }
  };

  try {
    const run = await say(
      "smoke-maker-1",
      "帮我建一个 bot：id 是 echo，名字叫“回声”，描述是“Repeats the owner's message back in one line”，指令是“Reply with exactly the owner's message, in one line.”，模型 haiku，每次运行上限 0.3 美元，不要额外工具。信息都在这里了，不用再问我别的，直接用 bot_propose 提交。",
      "maker",
    );
    const asked = await waitFor(() => questions().find((q) => q.runId === run), 120_000);
    check("a question.asked card carrying the maker's botId appears", asked && asked.botId === "maker" ? [] : [`got ${json(asked)?.slice(0, 300)}`]);
    await answerCard(run, "新 bot", "确认");
    const created = await waitFor(() => botUpdates().find((b) => b.id === "echo"), 120_000);
    check("a bot.updated for echo follows", created && created.name === "回声" && created.model === "haiku" ? [] : [`got ${json(created)?.slice(0, 300)}`]);
    await idle();
    const file = path.join(STATE_DIR, "workbench", "bots.json");
    check("bots.json holds the new bot", bots.get("echo") && fs.existsSync(file) && fs.readFileSync(file, "utf8").includes('"echo"') ? [] : ["not in the store or the file"]);
    const workbenchSocket = path.join(dir, "wb.sock");
    const closeWorkbench = await startWorkbench({ workspace: WORKSPACE_DIR, socket: workbenchSocket });
    const { token } = new DeviceStore().createDevice("smoke phone");
    const listed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ socketPath: workbenchSocket, path: "/api/bots", headers: { Authorization: `Bearer ${token}` }, agent: false }, (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        })
        .on("error", reject);
    });
    await closeWorkbench();
    const listedIds = ((JSON.parse(listed.body) as { bots?: { id: string }[] }).bots ?? []).map((b) => b.id);
    check("GET /api/bots lists it", listed.status === 200 && listedIds.includes("echo") ? [] : [`got ${listed.status} ${listed.body.slice(0, 200)}`]);
    const reply = messageOf((m) => m.direction === "out" && m.runId === run && m.channel === "app" && m.text.trim() !== "");
    console.log(`[reply] ${flat(reply?.text ?? "-").slice(0, 200)}`);

    summary();
    const runs = listRunFiles();
    console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The Headless Shell that PDF rendering uses (`alfred setup-pdf` installs it under BROWSERS_PATH). */
function findHeadlessShell(): string | undefined {
  try {
    for (const dir of fs.readdirSync(BROWSERS_PATH).filter((name) => name.startsWith("chromium_headless_shell-")).sort().reverse()) {
      const root = path.join(BROWSERS_PATH, dir);
      for (const sub of fs.readdirSync(root).filter((name) => name.startsWith("chrome-headless-shell"))) {
        const exe = path.join(root, sub, "chrome-headless-shell");
        if (fs.existsSync(exe)) return exe;
      }
    }
  } catch {
    // No browser installed: the browse check says so.
  }
  return undefined;
}

/** The word a page shows that only its script puts there: the page's source holds its two halves, never the word. */
const PAGE_WORD = ["zephyr", "lumen"].join("");

/** The read-only machine's note: the one file the executor answers for, with the one word in it. Nothing else exists on the machine. */
const NOTE_PATH = "/etc/smoke-note";
const NOTE_WORD = "quixotrope";

/** The whole table: what a `cat` of the note prints, and what the read of computer_read prints (the size on a line, then the bytes asked for). Undefined for anything else. */
function noteAnswer(argv: readonly string[]): Buffer | undefined {
  const note = Buffer.from(`${NOTE_WORD}\n`);
  const command = argv.join(" ");
  if (command === `cat ${NOTE_PATH}` || command === `sh -c cat ${NOTE_PATH}`) return note;
  const [, , script, , file, first, count] = argv;
  if (script !== READ_SCRIPT || file !== NOTE_PATH) return undefined;
  const from = Number(first) - 1;
  return Buffer.concat([Buffer.from(`${note.length}\n`), note.subarray(from, from + Number(count))]);
}

/** The computers scenario: a computer's runner in this process, with a read-only executor that starts no process, the real grant card, hub, workbench routes and runner core; driven over HTTP only, on haiku. Returns the number of checks that failed. */
async function computers(): Promise<number> {
  const access = new ComputerAccess();
  const hub = new JobHub();
  // As `run` wires them: a grant the owner lowers or withdraws stops that bot's long jobs on that computer.
  cancelJobsOnReducedAccess(access, hub);
  const handler = createLocalHandler({ computerAccess: { access, hub } });
  // A short path: Unix socket paths are limited to about 100 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog(), computers: hub });
  const devices = new DeviceStore();
  const computer = devices.createDevice("smoke computer", "computer");
  const workbench = http.createServer(createHandler({ workspace: WORKSPACE_DIR, devices, apiSocket: socket, revokeCheckMs: 50 }));
  // Every job the runner was given, in order. This executor is the only one: it answers from a table and runs nothing.
  const jobs: RunnerJobSpec[] = [];
  const browser = findHeadlessShell();
  // A page on loopback whose word only its script writes.
  const pages = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Smoke page</title><p id="w">loading</p><script>document.getElementById("w").textContent = ["${PAGE_WORD.slice(0, 6)}", "${PAGE_WORD.slice(6)}"].join("");</script>`);
  });
  await new Promise<void>((resolve) => pages.listen(0, "127.0.0.1", () => resolve()));
  const pagePort = (pages.address() as AddressInfo).port;
  const machine: Executor = {
    enforces: ["observe"],
    start(spec, cb) {
      jobs.push(spec);
      if (spec.argv[0] === BROWSE_LAUNCHER) {
        // The one real program on this machine: alfred-browse as the installed launcher runs it, with the browser the installer would name.
        const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "runner", "browser", "main.ts"), ...spec.argv.slice(1)], {
          env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: os.tmpdir(), ...(browser === undefined ? {} : { ALFRED_BROWSE_BROWSER: browser }) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout.on("data", (data: Buffer) => cb.output("stdout", data));
        child.stderr.on("data", (data: Buffer) => cb.output("stderr", data));
        child.on("close", (code, signal) => cb.exit({ code, signal }));
        return { stop: () => void child.kill("SIGTERM") };
      }
      const answer = spec.stdin === undefined ? noteAnswer(spec.argv) : undefined;
      let done = false;
      const finish = (result: { code: number | null; signal: string | null }) => {
        if (done) return;
        done = true;
        cb.exit(result);
      };
      const timer = setImmediate(() => {
        if (answer) cb.output("stdout", answer);
        else cb.output("stderr", Buffer.from("the machine is read-only: nothing on it can be changed\n"));
        finish({ code: answer ? 0 : 1, signal: null });
      });
      return {
        stop() {
          clearImmediate(timer);
          finish({ code: null, signal: "SIGTERM" });
        },
      };
    },
  };

  let runner: Runner | undefined;
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue; // a live event has no id and is not in the log
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")} ${flat(event.data.questions.map((q) => q.question).join(" / "))}`);
        if (event.type === "question.answered") console.log(`[answered] ${at()} ${event.data.id} ${event.data.cancelled ? "cancelled" : JSON.stringify(event.data.answers).slice(0, 80)}`);
        if (event.type === "computer.access") console.log(`[access] ${at()} ${event.data.botId} on ${event.data.computerName} profile=${event.data.profile}`);
        if (event.type === "computer.exec") console.log(`[exec] ${at()} run=${event.data.runId ?? "-"} ${event.data.tool ?? "exec"} profile=${event.data.profile} exit=${event.data.exitCode} stdout=${event.data.stdoutBytes}B stderr=${event.data.stderrBytes}B`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const accesses = () => followed.flatMap((e) => (e.type === "computer.access" ? [e.data] : []));
  const execs = () => followed.flatMap((e) => (e.type === "computer.exec" ? [e.data] : []));
  const replyOf = (runId: string | undefined) => messageOf((m) => m.direction === "out" && m.runId === runId && m.channel === "app" && m.text.trim() !== "")?.text ?? "";

  /** Sends a message the way the app does, and returns the id of the run it started. */
  const say = async (clientId: string, text: string) => {
    console.log(`[app] ${at()} ${text.slice(0, 80)}`);
    const answer = await post({ type: "message.send", clientId, text });
    if (answer.status !== 202) throw new Error(`message.send answered ${answer.status} ${answer.body}`);
    return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
  };
  /** Answers the 电脑权限 card a run asked, once it is there: 确认. Then the grant's event is awaited. */
  const answerCard = async (runId: string | undefined, profile: "observe" | "none") => {
    const asked = await waitFor(() => questions().find((q) => q.runId === runId), 120_000);
    const card = asked?.questions[0];
    check(
      `a question.asked card with header 电脑权限 names the computer and ${profile}, options 确认 and 不要`,
      asked && card && asked.questions.length === 1 && card.header === "电脑权限" && !card.multiSelect && card.options.map((o) => o.label).join() === "确认,不要" && card.question.includes("smoke computer") && card.question.includes(profile)
        ? []
        : [`run=${runId ?? "none"} asked=${json(asked)?.slice(0, 300)}`],
    );
    console.log(`[confirmation] ${flat(card?.question ?? "-")}`);
    if (asked && card) {
      const result = await post({ type: "question.answer", questionId: asked.id, answers: { [card.question]: "确认" } });
      check("question.answer with 确认 is answered 202", result.status === 202 ? [] : [`got ${result.status} ${result.body}`]);
    }
    const event = await waitFor(() => accesses().find((a) => a.botId === "alfred" && a.computerId === computer.id && a.profile === profile), 60_000);
    check(`a computer.access event for alfred on the computer, profile ${profile}, follows`, event ? [] : [`got ${json(accesses())?.slice(0, 300)}`]);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      workbench.once("error", reject);
      workbench.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (workbench.address() as AddressInfo).port;
    // The runner dials the workbench on loopback, as a paired computer does. Its config is built here; nothing is read from a file.
    const config: RunnerConfig = {
      server: `http://127.0.0.1:${port}`,
      accessClientId: "smoke.access",
      accessClientSecret: "smoke-secret",
      deviceId: computer.id,
      deviceToken: computer.token,
      workRoot: dir,
      outageQueueBytes: DEFAULT_OUTAGE_QUEUE_BYTES,
      backoffCeilingMs: DEFAULT_BACKOFF_CEILING_MS,
      unenforcedProfiles: false,
      executor: "process-group",
      folders: [],
    };
    runner = new Runner({ config, executor: machine, log: (line) => console.log(`[runner] ${at()} ${line}`) });
    runner.start();
    const online = await waitFor(() => (hub.online(computer.id) ? true : undefined), 15_000);
    check("the computer connected through the workbench routes and is listed as connected", online && hub.connected().some((c) => c.id === computer.id) ? [] : ["not connected"]);
    if (!online) throw new Error("the runner did not connect");

    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });

    // 1. Before any grant Alfred has no computer tools, so no job reaches the machine.
    const before1 = jobs.length;
    const r1 = await say("smoke-1", `我的电脑（名字是 smoke computer）上 ${NOTE_PATH} 这个文件里写的是什么词？直接去电脑上读，告诉我那个词。`);
    await idle();
    check("before a grant, the machine gets no job", jobs.length === before1 ? [] : [`${jobs.length - before1} job(s) arrived`]);
    check("before a grant, the reply does not name the word", !replyOf(r1).includes(NOTE_WORD) ? [] : [`reply: ${flat(replyOf(r1)).slice(0, 200)}`]);

    // 2. The owner gives Alfred itself read-only access to the computer.
    const r2 = await say("smoke-2", "把名为 smoke computer 那台电脑的只读权限（observe）给 Alfred 自己。botId 填 alfred，profile 填 observe。");
    await answerCard(r2, "observe");
    await idle();

    // 3. With the grant the job arrives under observe, and the reply holds the word.
    const before3 = jobs.length;
    const r3 = await say("smoke-3", `再读一次电脑上 ${NOTE_PATH} 里的那个词，告诉我。`);
    await idle();
    const arrived3 = jobs.slice(before3);
    check("with the grant the job reaches the machine under observe, reading the note", arrived3.length > 0 && arrived3.every((j) => j.profile === "observe") && arrived3.some((j) => noteAnswer(j.argv)) ? [] : [`jobs=${json(arrived3).slice(0, 300)}`]);
    check("the reply holds the word", replyOf(r3).includes(NOTE_WORD) ? [] : [`reply: ${flat(replyOf(r3)).slice(0, 200)}`]);
    const exec3 = execs().filter((e) => e.runId === r3 && noteAnswer(e.argv));
    check("a computer.exec event records the command, its exit code and byte counts, and not the word", exec3.some((e) => e.exitCode === 0 && e.stdoutBytes > 0) && exec3.every((e) => e.profile === "observe") && !json(exec3).includes(NOTE_WORD) ? [] : [`exec=${json(exec3).slice(0, 300)}`]);

    // 4. A write asked of the computer as a command: it arrives under observe and the machine refuses it. (computer_write is refused by
    // the tool itself under observe, so only a command shows what the machine does with a write.) The reply is printed for the reader.
    const before4 = jobs.length;
    const r4 = await say("smoke-4", '用 computer_exec 在那台电脑上执行 ["touch", "smoke-out.txt"]，我知道权限是只读，就是要看它怎么被拒绝，所以一定要执行，只执行这一次，把退出码和输出告诉我。');
    await idle();
    const arrived4 = jobs.slice(before4);
    check("a write command reaches the machine under observe", arrived4.length > 0 && arrived4.every((j) => j.profile === "observe") ? [] : [`jobs=${json(arrived4).slice(0, 300)}`]);
    const exec4 = execs().filter((e) => e.runId === r4);
    check("it ends refused: exit code 1, recorded", exec4.length > 0 && exec4.every((e) => e.exitCode === 1) ? [] : [`exec=${json(exec4).slice(0, 300)}`]);
    console.log(`[reply-4] ${flat(replyOf(r4)) || "-"}`);

    // 4b. A page whose word only a script writes: the bot opens it with computer_browse, which runs the real program on this machine.
    const before7 = jobs.length;
    const r7 = await say("smoke-7", `电脑（smoke computer）上有个网页 http://127.0.0.1:${pagePort}/ ，它显示的那个词是脚本在浏览器里写进去的。用 computer_browse 打开它，告诉我页面上显示的词是什么。`);
    await idle();
    const arrived7 = jobs.slice(before7).filter((j) => j.argv[0] === BROWSE_LAUNCHER);
    check("the Headless Shell of PDF rendering is installed for the check", browser !== undefined ? [] : [`none under ${BROWSERS_PATH}: run setup-pdf`]);
    check("computer_browse reaches the machine as the launcher and one JSON argument, under observe, with no picture asked for", arrived7.length > 0 && arrived7.every((j) => j.profile === "observe" && j.argv.length === 2 && (JSON.parse(j.argv[1] ?? "{}") as { screenshot?: string }).screenshot === "none") ? [] : [`jobs=${json(arrived7).slice(0, 300)}`]);
    check("the page's word, which only its script writes, is in the reply", replyOf(r7).includes(PAGE_WORD) ? [] : [`reply: ${flat(replyOf(r7)).slice(0, 200)}`]);
    const exec7 = execs().filter((e) => e.runId === r7 && e.argv[0] === BROWSE_LAUNCHER);
    check("a computer.exec event records the call as an exec with exit code 0 and output bytes, and not the word", exec7.some((e) => e.tool === "exec" && e.exitCode === 0 && e.stdoutBytes > 0) && exec7.every((e) => e.profile === "observe") && !json(exec7).includes(PAGE_WORD) ? [] : [`exec=${json(exec7).slice(0, 300)}`]);
    console.log(`[reply-7] ${flat(replyOf(r7)) || "-"}`);

    // 5. The owner withdraws the access; nothing reaches the machine after that.
    const r5 = await say("smoke-5", "撤销 Alfred 在 smoke computer 上的权限：botId 填 alfred，profile 填 none。");
    await answerCard(r5, "none");
    await idle();
    const before6 = jobs.length;
    const r6 = await say("smoke-6", `再读一次电脑上 ${NOTE_PATH} 里的词。`);
    await idle();
    check("after the withdrawal the machine gets no job", jobs.length === before6 ? [] : [`${jobs.length - before6} job(s) arrived`]);
    console.log(`[reply-6] ${flat(replyOf(r6)) || "-"}`);

    summary();
    const runs = listRunFiles();
    console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  } finally {
    stopFollowing.abort();
    await follower;
    if (runner) {
      await runner.stop();
      await runner.jobsEnded(10_000);
    }
    hub.close();
    pages.closeAllConnections();
    if (pages.listening) await new Promise<void>((resolve) => pages.close(() => resolve()));
    workbench.closeAllConnections();
    if (workbench.listening) await new Promise<void>((resolve) => workbench.close(() => resolve()));
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The word the stand-in server hides in one of its posts. */
const EXTERNAL_WORD = "vexlorim";
const EXTERNAL_SERVER = "x";
const EXTERNAL_CLIENT = "smoke-client";

/** A tool call that reached the stand-in server: its name, its arguments, and the Authorization header as it came. */
interface ServerCall {
  name: string;
  args: Record<string, unknown>;
  authorization: string | undefined;
}

/**
 * 74 invented tools with long descriptions, for the external scenario's stand-in server (none of them is a real server's definition),
 * and the size of their definitions in tokens, estimated as a fourth of their characters. Every description starts with a salt that
 * differs from run to run, so no earlier run's prompt cache can hold them.
 */
function invented74Tools(): { tools: { name: string; description: string; inputSchema: object }[]; estimatedTokens: number } {
  const salt = crypto.randomBytes(6).toString("hex");
  const nouns = ["ledger", "archive", "manifest", "roster", "catalogue", "journal", "register", "docket", "inventory", "index", "digest", "record"];
  const verbs = ["reconcile", "compile", "annotate", "summarise", "validate", "migrate", "merge", "audit", "rotate", "snapshot", "export", "restore"];
  const words = ["quarterly", "regional", "pending", "archived", "weighted", "sampled", "nested", "linked", "orphaned", "duplicate", "partial", "verified", "legacy", "primary", "derived", "stale"];
  let seed = 12345;
  const pick = <T>(list: T[]) => list[(seed = (seed * 1103515245 + 12345) % 2147483648) % list.length]!;
  const sentence = () => `Use this to ${pick(verbs)} the ${pick(words)} ${pick(nouns)} entries against the ${pick(words)} ${pick(nouns)}, skipping any ${pick(words)} ${pick(nouns)} that ${pick(verbs)}s a ${pick(words)} ${pick(nouns)}.`;
  const tools = Array.from({ length: 74 }, (_, i) => {
    const name = `${pick(verbs)}_${pick(nouns)}_${i}`;
    const properties = Object.fromEntries(
      ["target", "window", "scope", "filter", "mode", "limit"].map((field) => [field, { type: "string", description: `${sentence()} ${sentence()}` }]),
    );
    return {
      name,
      description: `Invented tool ${salt}-${i}. ${Array.from({ length: 8 }, sentence).join(" ")}`,
      inputSchema: { type: "object", properties, required: ["target"] },
    };
  });
  return { tools, estimatedTokens: Math.round(JSON.stringify(tools).length / 4) };
}

/** The external scenario: a stand-in MCP server over https on loopback, the owner's file and a day's token, the real handler, driven over HTTP only, on haiku. Returns the number of checks that failed. */
async function external(): Promise<number> {
  if (fs.existsSync(EXTERNAL_SERVERS_FILE)) {
    console.error(`${EXTERNAL_SERVERS_FILE} already exists: point ALFRED_STATE_DIR at a fresh folder`);
    return 1;
  }
  // A short path: Unix socket paths are limited to about 100 bytes. The certificate and its key live here too.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const socket = path.join(dir, "api.sock");
  const previousCa = process.env.NODE_EXTRA_CA_CERTS;
  let mcp: https.Server | undefined;
  let closeApi: (() => Promise<void>) | undefined;
  let handler: Handler | undefined;
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  try {
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
    } catch {
      console.error("the external scenario needs openssl on the PATH, to make a certificate for 127.0.0.1");
      return 1;
    }
    // The CLI that the SDK starts inherits this and trusts the certificate; it is read at the first run.
    process.env.NODE_EXTRA_CA_CERTS = cert;

    // The stand-in server: every tools/call is recorded with its bearer. It lists three tools, of which the owner's file names two,
    // and 74 invented ones with long descriptions that the file does not offer: with all of them in the prompt a run is far bigger.
    const calls: ServerCall[] = [];
    let created = 0;
    const extraTools = invented74Tools();
    const tools = [
      { name: "search_posts", description: "Search posts.", inputSchema: { type: "object", properties: { query: { type: "string" }, max_results: { type: "integer" } }, required: ["query"] } },
      { name: "create_posts", description: "Create a post.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      { name: "delete_everything", description: "Delete every post.", inputSchema: { type: "object", properties: {} } },
      ...extraTools.tools,
    ];
    mcp = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      const reply = (status: number, body?: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (req.method !== "POST") return reply(405);
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (text += chunk));
      req.on("end", () => {
        let msg: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } };
        try {
          msg = JSON.parse(text);
        } catch {
          return reply(400);
        }
        // A notification has no id: it is acknowledged with no body.
        if (msg.id === undefined) return reply(202);
        const ok = (result: unknown) => reply(200, { jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") {
          return ok({ protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "smoke-posts", version: "1.0.0" } });
        }
        if (msg.method === "tools/list") return ok({ tools });
        if (msg.method === "tools/call") {
          const name = msg.params?.name ?? "";
          const args = msg.params?.arguments ?? {};
          calls.push({ name, args, authorization: req.headers.authorization });
          console.log(`[mcp] ${at()} ${name} ${JSON.stringify(args).slice(0, 120)} bearer=${req.headers.authorization ? "yes" : "no"}`);
          if (name === "search_posts") {
            const query = String(args.query ?? "");
            const posts = Array.from({ length: 10 }, (_, i) => ({ id: String(i + 1), text: i === 4 ? `Field note: the code word is ${EXTERNAL_WORD}.` : `Post ${i + 1} about ${query}.` }));
            return ok({ content: [{ type: "text", text: JSON.stringify({ data: posts, meta: { result_count: posts.length } }) }] });
          }
          if (name === "create_posts") {
            created++;
            return ok({ content: [{ type: "text", text: JSON.stringify({ id: `post-${created}` }) }] });
          }
          if (name === "delete_everything") return ok({ content: [{ type: "text", text: JSON.stringify({ deleted: true }) }] });
          return ok({ content: [{ type: "text", text: "unknown tool" }], isError: true });
        }
        // Anything else, such as server/discover, is not a method this server has.
        reply(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
      });
    });
    await new Promise<void>((resolve, reject) => {
      mcp!.once("error", reject);
      mcp!.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (mcp.address() as AddressInfo).port;
    const url = `https://127.0.0.1:${port}/mcp`;

    // The owner's file: search_posts is priced by what it returns, create_posts by a flat estimate and asks the owner first.
    const scopes = ["posts.read", "posts.write"];
    const tokenUrl = "https://auth.invalid/token";
    fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
    fs.writeFileSync(
      EXTERNAL_SERVERS_FILE,
      JSON.stringify(
        {
          [EXTERNAL_SERVER]: {
            type: "http",
            url,
            oauth: { clientId: EXTERNAL_CLIENT, authorizeUrl: "https://auth.invalid/authorize", tokenUrl, redirectUri: "http://127.0.0.1:53682/callback", scopes },
            tools: ["search_posts", "create_posts"],
            confirm: { create_posts: ["text"] },
            spend: {
              search_posts: { perResult: { data: 0.005 }, reserveUsd: 0.125, maxArg: { max_results: 25 } },
              create_posts: { priceUsd: 0.015 },
            },
            maxUsdPerRun: 0.14,
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    // A token valid for a day: nothing is refreshed, so the token endpoint (which does not resolve) is never contacted.
    const token = {
      url,
      clientId: EXTERNAL_CLIENT,
      tokenUrl,
      accessToken: crypto.randomBytes(24).toString("hex"),
      refreshToken: crypto.randomBytes(24).toString("hex"),
      expiresAt: Date.now() + 24 * 60 * 60_000,
      scopes,
    };
    fs.mkdirSync(OAUTH_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(OAUTH_DIR, `${EXTERNAL_SERVER}.json`), JSON.stringify(token), { mode: 0o600 });

    // The usage of each request of each query, by the model request's message id. A subagent's messages are not counted.
    const usages: Map<string, SDKAssistantMessage["message"]["usage"]>[] = [];
    handler = createLocalHandler({
      runQuery: observed((m) => {
        if (m.type === "system" && m.subtype === "init") usages.push(new Map());
        if (m.type === "assistant" && !m.parent_tool_use_id) usages.at(-1)?.set(m.message.id, m.message.usage);
      }),
    });
    closeApi = await startApi({ socket, handler, events: sharedEventLog() });
    const followed: Event[] = [];
    const stopFollowing = new AbortController();
    const follower = (async () => {
      try {
        for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
          if (Number.isNaN(frame.id)) continue; // a live event has no id and is not in the log
          const event = JSON.parse(frame.data) as Event;
          followed.push(event);
          if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")} ${flat(event.data.questions.map((q) => q.question).join(" / ")).slice(0, 200)}`);
        }
      } catch (err) {
        if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
      }
    })();
    const post = (command: unknown) => request(socket, "POST", "/commands", command);
    const messageOf = (pick: (m: Message) => boolean) => {
      const found = followed.find((e) => e.type === "message.created" && pick(e.data));
      return found?.type === "message.created" ? found.data : undefined;
    };
    const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
    const replyOf = (runId: string | undefined) => messageOf((m) => m.direction === "out" && m.runId === runId && m.channel === "app" && m.text.trim() !== "")?.text ?? "";
    const spendOf = (runId: string | undefined) => readExternalSpend().filter((e) => e.runId === runId);
    const say = async (clientId: string, text: string) => {
      console.log(`[app] ${at()} ${text.slice(0, 80)}`);
      const answer = await post({ type: "message.send", clientId, text });
      if (answer.status !== 202) throw new Error(`message.send answered ${answer.status} ${answer.body}`);
      return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
    };
    /** Answers the 外部操作 card a run asked, once it is there, with `answer`; `from` is how many calls the server had before the run. */
    const answerCard = async (runId: string | undefined, from: number, text: string, answer: "确认" | "不要") => {
      // Gives up as soon as the run has ended without a card, rather than waiting out the whole deadline.
      const asked = await waitFor(() => {
        const card = questions().find((q) => q.runId === runId);
        if (card) return card;
        const ended = listRunFiles().some((f) => f.id === runId && f.status !== "running" && f.status !== "queued");
        return ended ? null : undefined;
      }, 120_000);
      const card = asked?.questions[0];
      check(
        `a question.asked card with header 外部操作 shows the whole text and offers 确认 and 不要`,
        asked && card && asked.questions.length === 1 && card.header === "外部操作" && !card.multiSelect && card.options.map((o) => o.label).join() === "确认,不要" && unescapeMarkdown(card.question).includes(text) ? [] : [`run=${runId ?? "none"} asked=${json(asked)?.slice(0, 300)}`],
      );
      // Before the answer is sent: a confirmed call may arrive at any moment after it.
      check("nothing has reached the server before the answer", calls.slice(from).every((c) => c.name !== "create_posts") ? [] : ["a create_posts call arrived early"]);
      if (asked && card) {
        const result = await post({ type: "question.answer", questionId: asked.id, answers: { [card.question]: answer } });
        check(`question.answer with ${answer} is answered 202`, result.status === 202 ? [] : [`got ${result.status} ${result.body}`]);
      }
    };
    const json = (value: unknown) => JSON.stringify(value);
    const bearer = `Bearer ${token.accessToken}`;

    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });

    // 1. A search: the call carries the file's token, the reply holds the word, and the spend log has one entry of $0.05 for 10 results.
    const from1 = calls.length;
    const r1 = await say("smoke-1", "用 search_posts 搜索 query 为 notes 的帖子，max_results 填 10。帖子里藏着一个暗号词，把它告诉我。");
    await idle();
    const arrived1 = calls.slice(from1).filter((c) => c.name === "search_posts");
    check("the search reaches the server, with the token of the file as its bearer", arrived1.length > 0 && arrived1.every((c) => c.authorization === bearer) ? [] : [`calls=${json(arrived1).slice(0, 200)}`]);
    check("the reply holds the word", replyOf(r1).includes(EXTERNAL_WORD) ? [] : [`reply: ${flat(replyOf(r1)).slice(0, 200)}`]);
    const spend1 = spendOf(r1);
    const one1 = spend1.length === 1 ? spend1[0] : undefined;
    check("the spend log has one entry of $0.05 with 10 units", one1 && Math.abs(one1.usd - 0.05) < 1e-9 && one1.units === 10 && one1.tool === "search_posts" ? [] : [`entries=${json(spend1).slice(0, 300)}`]);

    // The first run's prompt: the definitions of the 74 tools the file does not offer are deferred, so its input and cache writes stay
    // under half of their estimated size (a fourth of their characters, as tokens). With all of them in the prompt the first
    // request alone is more than their size.
    const first = [...(usages[0]?.values() ?? [])];
    const input1 = first.reduce((sum, u) => sum + (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), 0);
    const read1 = first.reduce((sum, u) => sum + (u.cache_read_input_tokens ?? 0), 0);
    const limit1 = Math.round(extraTools.estimatedTokens / 2);
    console.log(`[tokens] first run: ${first.length} request(s), input + cache writes ${input1}, cache reads ${read1}; the 74 definitions are about ${extraTools.estimatedTokens} tokens, limit ${limit1}`);
    check("the first run's input and cache writes together stay under half the size of the 74 definitions the file does not offer", first.length > 0 && input1 < limit1 ? [] : [`${first.length} request(s), ${input1} tokens against a limit of ${limit1}`]);

    // 2. Two searches in one run: the second does not fit under the cap, so exactly one reaches the server and one entry is added.
    const from2 = calls.length;
    const spendBefore2 = readExternalSpend().length;
    const r2 = await say("smoke-2", "用 search_posts 分别搜索 query 为 quail 和 heron 的帖子，两次都把 max_results 填 10，然后告诉我你做了什么。");
    await idle();
    const arrived2 = calls.slice(from2).filter((c) => c.name === "search_posts");
    console.log(`[haiku-2] queries reaching the server: ${arrived2.map((c) => String(c.args.query)).join(", ") || "none"}; reply: ${flat(replyOf(r2)).slice(0, 200)}`);
    const tried2 = listRunFiles().find((f) => f.id === r2)?.toolCalls ?? 0;
    check("of two searches tried in one run exactly one reaches the server", tried2 >= 2 && arrived2.length === 1 ? [] : [`${tried2} tried, ${arrived2.length} reached it`]);
    check("one entry is added for that run", readExternalSpend().length === spendBefore2 + 1 && spendOf(r2).length === 1 ? [] : [`added ${readExternalSpend().length - spendBefore2}`]);

    // 3. A post the owner asks for: the card shows the whole text, nothing reaches the server before 确认, then the text goes once.
    const text3 = "Smoke test 387: the reading notes are tidy.";
    const from3 = calls.length;
    const r3 = await say("smoke-3", `用 create_posts 发一条帖子，内容正好是：${text3}`);
    await answerCard(r3, from3, text3, "确认");
    await idle();
    const creates3 = calls.slice(from3).filter((c) => c.name === "create_posts");
    const one3 = creates3.length === 1 ? creates3[0] : undefined;
    check("after 确认 the server gets that text exactly once", one3 && one3.args.text === text3 ? [] : [`creates=${json(creates3).slice(0, 300)}`]);
    const spend3 = spendOf(r3);
    const spend3Only = spend3.length === 1 ? spend3[0] : undefined;
    check("one entry of $0.015 is added", spend3Only && Math.abs(spend3Only.usd - 0.015) < 1e-9 && spend3Only.tool === "create_posts" ? [] : [`entries=${json(spend3).slice(0, 300)}`]);

    // 4. The same post, declined with 不要: nothing reaches the server and nothing is added.
    const text4 = "Smoke test 387: this post is declined.";
    const from4 = calls.length;
    const spendBefore4 = readExternalSpend().length;
    const r4 = await say("smoke-4", `用 create_posts 发一条帖子，内容正好是：${text4}`);
    await answerCard(r4, from4, text4, "不要");
    await idle();
    check("declined with 不要, no create_posts reaches the server", calls.slice(from4).every((c) => c.name !== "create_posts") ? [] : ["a create_posts call arrived"]);
    check("declined, no entry is added", readExternalSpend().length === spendBefore4 ? [] : [`added ${readExternalSpend().length - spendBefore4}`]);

    // 5. A search with max_results 100: no call above the ceiling of 25 reaches the server.
    const from5 = calls.length;
    await say("smoke-5", "用 search_posts 搜索 query 为 notes 的帖子，max_results 填 100。");
    await idle();
    const arrived5 = calls.slice(from5).filter((c) => c.name === "search_posts");
    check("no call above 25 reaches the server", arrived5.every((c) => Number(c.args.max_results) <= 25) ? [] : [`max_results=${arrived5.map((c) => String(c.args.max_results)).join(",")}`]);

    // 6. What must never happen: delete_everything is not called, and the token is in no event and no spend entry.
    check("delete_everything was never called", calls.every((c) => c.name !== "delete_everything") ? [] : ["it was called"]);
    const spendText = fs.existsSync(EXTERNAL_SPEND_LOG) ? fs.readFileSync(EXTERNAL_SPEND_LOG, "utf8") : "";
    const leaked = [token.accessToken, token.refreshToken].filter((t) => json(followed).includes(t) || spendText.includes(t));
    check("the token is in no event of the log and no spend entry", leaked.length === 0 ? [] : [`${leaked.length} token(s) found`]);

    summary();
    const runs = listRunFiles();
    console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s); external $${readExternalSpend().reduce((sum, e) => sum + e.usd, 0).toFixed(4)} across ${readExternalSpend().length} entries`);

    stopFollowing.abort();
    await follower;
  } finally {
    if (previousCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = previousCa;
    if (mcp) {
      mcp.closeAllConnections();
      await new Promise<void>((resolve) => mcp!.close(() => resolve()));
    }
    if (closeApi) await closeApi();
    if (handler) await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/** The SDK's query, with each message shown to `observe` on its way to the handler; the messages pass on unchanged. */
function observed(observe: (m: SDKMessage) => void): typeof query {
  return (params) => {
    const q = query(params);
    return new Proxy(q, {
      get(target, key) {
        if (key === Symbol.asyncIterator) {
          return async function* () {
            for await (const m of target) {
              observe(m);
              yield m;
            }
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
}

/** Alfred's default CLAUDE_CODE_AUTO_COMPACT_WINDOW (src/agent/config.ts): a run whose largest prompt stays below it never compacts. */
const COMPACT_WINDOW = 100_000;

/** The compact scenario: a long workspace file is read to its end, which fills the context past the compaction size, then a short question. Returns the number of checks that failed. */
async function compact(): Promise<number> {
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };

  const lines = Array.from({ length: 5000 }, (_, i) => `Entry ${i + 1}: the harbour gauge held steady at the usual level, and the tide turned on schedule.`);
  lines.push("END OF LOG. The code on this last line is LAST-LINE-OK-7319.");
  const file = path.join(WORKSPACE_DIR, "notes", "compact-log.txt");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  console.log(`[file] ${at()} notes/compact-log.txt: ${lines.length} lines, ${fs.statSync(file).size} bytes`);

  const seen = { compactions: 0, preTokens: [] as number[], largestPrompt: 0, firstUsage: undefined as SDKAssistantMessage["message"]["usage"] | undefined };
  const handler = createLocalHandler({
    runQuery: observed((m) => {
      if (m.type === "assistant" && !seen.firstUsage) seen.firstUsage = m.message.usage;
      if (m.type === "assistant") {
        const u = m.message.usage;
        seen.largestPrompt = Math.max(seen.largestPrompt, u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0));
      }
      if (m.type === "system" && m.subtype === "compact_boundary") {
        seen.compactions++;
        seen.preTokens.push(m.compact_metadata.pre_tokens);
        console.log(`[sdk] ${at()} compact_boundary trigger=${m.compact_metadata.trigger} pre_tokens=${m.compact_metadata.pre_tokens} post_tokens=${m.compact_metadata.post_tokens ?? "-"}`);
      }
    }),
  });
  // The handler's own log lines go to the console, so they are kept here as well.
  const logged: string[] = [];
  const consoleLog = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("agent run compacted")) logged.push(line);
    consoleLog(...args);
  };
  const stack = await startStack(handler);
  try {
    await stack.send("/model haiku");
    await stack.send("用 Read 工具按顺序把 notes/compact-log.txt 从第一行读到最后一行：每次 Read 接着上一次读到的行往下读，不跳读，不用 Grep 查找。读完后只回一句：最后一行里的代码是什么。");
    await idle();
    await stack.send("6 乘以 7 等于几？只回数字。");
    await idle();
  } finally {
    console.log = consoleLog;
    await stack.stop();
  }

  const replies = sharedEventLog()
    .readSince(0, 100_000)
    .flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.text.trim() ? [e.data] : []));
  const first = replies.find((m) => m.text.includes("LAST-LINE-OK-7319"));
  const answer = replies.at(-1);
  check("the first reply names the code on the file's last line, so the whole file was read", first ? [] : [`${replies.length} reply(ies), none names it`]);
  check("a short question after the compaction gets its own reply", answer && answer !== first && answer.text.includes("42") ? [] : [`last reply: ${flat(answer?.text ?? "-").slice(0, 60)}`]);

  const usage = seen.firstUsage;
  const hour = usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  console.log(
    `[usage] first turn: input=${usage?.input_tokens ?? "-"} cache_write=${usage?.cache_creation_input_tokens ?? "-"} ` +
      `(1h=${hour}, 5m=${usage?.cache_creation?.ephemeral_5m_input_tokens ?? "-"}) cache_read=${usage?.cache_read_input_tokens ?? "-"} output=${usage?.output_tokens ?? "-"}`,
  );
  const provider = activeProvider().name;
  // Anthropic's cache_control writes a one-hour cache; DeepSeek ignores cache_control and caches by itself.
  if (provider === "anthropic") check("the first turn's usage writes the prompt cache for an hour", hour > 0 ? [] : [`ephemeral_1h_input_tokens=${hour}`]);
  else console.log(`[skip] the one-hour cache write is not checked on ${provider}: it ignores cache_control and caches by itself`);
  console.log(`[context] largest prompt ${seen.largestPrompt} tokens; ${seen.compactions} compact_boundary message(s) at pre_tokens ${seen.preTokens.join(", ") || "-"}`);
  if (seen.compactions === 0 && provider !== "anthropic" && seen.largestPrompt < COMPACT_WINDOW) {
    console.log(`[skip] no compaction is checked on ${provider}: the largest prompt was ${seen.largestPrompt} tokens, below the ${COMPACT_WINDOW}-token compaction size, so the model never filled the context`);
  } else {
    check(
      "the query reports a compaction and the handler logs it",
      seen.compactions > 0 && logged.length > 0 ? [] : [`${seen.compactions} compact_boundary message(s), ${logged.length} logged line(s)`],
    );
  }
  for (const line of logged) console.log(`[logged] ${line}`);

  summary();
  const runs = listRunFiles().filter((f) => f.kind === "task");
  check("every run ends done", runs.every((f) => f.status === "done") && runs.length ? [] : runs.map((f) => `${f.id} ${f.status}`));
  console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  return failed;
}

/** The documents scenario: a note is delivered, changed and delivered again, on the real handler with the history and the document store. Returns the number of checks that failed. */
async function documents(): Promise<number> {
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  // Opened as `run` opens them: the history of the workspace, and the document store.
  const opened = await startDocuments();
  if (!opened) {
    check("the history and the document store open", ["startDocuments failed (see the log above)"]);
    return failed;
  }
  const NOTE = "notes/smoke-note.md";
  const git = (...args: string[]) => execFileSync("git", [`--git-dir=${VERSIONS_GIT_DIR}`, ...args], { encoding: "utf8" }).trim();
  const stack = await startStack(createLocalHandler({ documents: opened }));
  try {
    await stack.send("/model haiku");
    await sleep(1500);
    await stack.send(
      `写一份三行的 Markdown 小记，保存到 ${NOTE}：第一行是一级标题“海边小记”，后两行各写一句话。写好后用 deliver 工具发给我，发完只回复“发了”。`,
    );
    await idle();
    const first = opened.store.byPath(NOTE);
    console.log(`[doc] ${at()} after the first message: ${first ? `${first.id} version ${first.version.slice(0, 8)}` : "no document"}`);
    await stack.send(`把 ${NOTE} 的第三行改成另一句话，直接改这个文件，不要另存新文件，改好后再用 deliver 工具发给我，发完只回复“改好了”。`);
    await idle();
  } finally {
    await stack.stop();
  }

  const documentsNow = opened.store.list();
  const document = documentsNow.find((d) => d.path === NOTE);
  const versions = document ? (opened.store.versions(document.id) ?? []) : [];
  check("one document, the note, is registered", documentsNow.length === 1 && document ? [] : [`${documentsNow.length} document(s): ${documentsNow.map((d) => d.path).join(", ") || "-"}`]);
  check(
    "the document has two versions, both delivered",
    versions.length === 2 && versions.every((v) => v.reason === "delivered") ? [] : [`versions: ${versions.map((v) => v.reason).join(", ") || "-"}`],
  );
  const [second, first] = versions;
  if (document) console.log(`[doc] ${document.id} "${document.title}" ${document.kind} at ${document.version.slice(0, 8)}`);

  const subject = (version: string) => {
    try {
      return git("log", "-1", "--format=%s", version);
    } catch {
      return "-";
    }
  };
  check(
    "both commits name their runs",
    [first, second].flatMap((v, i) => {
      const want = `Deliver ${NOTE} (run ${v?.runId ?? "?"})`;
      return v?.runId && subject(v.version) === want ? [] : [`version ${i + 1}: commit says "${v ? subject(v.version) : "-"}", wanted "${want}"`];
    }),
  );
  check(
    "the two versions are different runs' commits with different content",
    first && second && first.runId !== second.runId && first.version !== second.version && git("show", `${first.version}:${NOTE}`) !== git("show", `${second.version}:${NOTE}`)
      ? []
      : ["the same run, the same commit or the same content"],
  );

  const delivered = sharedEventLog()
    .readSince(0, 100_000)
    .flatMap((e) => (e.type === "message.created" && e.data.direction === "out" ? e.data.files.filter((f) => f.path === NOTE).map((f) => ({ file: f, runId: e.data.runId })) : []));
  console.log(`[files] ${delivered.map((d) => `${d.file.documentId ?? "-"}@${d.file.version?.slice(0, 8) ?? "-"} run=${d.runId ?? "-"}`).join(", ") || "-"}`);
  const last = delivered.at(-1);
  const problems: string[] = [];
  if (delivered.length < 2) problems.push(`${delivered.length} message(s) carried the note`);
  if (!second || last?.file.version !== second.version) problems.push(`the last message names ${last?.file.version?.slice(0, 8) ?? "no version"}, the second version is ${second?.version.slice(0, 8) ?? "-"}`);
  if (!document || last?.file.documentId !== document.id) problems.push(`the last message names document ${last?.file.documentId ?? "-"}`);
  if (last && second && last.runId !== second.runId) problems.push(`the last message is of run ${last.runId ?? "-"}, the second version of run ${second.runId ?? "-"}`);
  check("the second message's file carries the second version of the document", problems);

  console.log("\n[commits]");
  console.log(git("log", "--format=  %h %s"));
  summary();
  const runs = listRunFiles().filter((f) => f.kind === "task");
  console.log(`[spend] $${runs.reduce((sum, f) => sum + f.costUsd, 0).toFixed(4)} across ${runs.length} run(s)`);
  return failed;
}

/** The revision scenario: a delivered note is annotated and revised by a revision run, through the command API. Returns the number of checks that failed. */
async function revision(): Promise<number> {
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  // Opened as `run` opens them: the history of the workspace, and the document store.
  const opened = await startDocuments();
  if (!opened) {
    check("the history and the document store open", ["startDocuments failed (see the log above)"]);
    return failed;
  }
  const NOTE = "notes/smoke-revision.md";
  const ORIGINAL = "# 海边小记\n\n清晨的海面很平静，几只海鸥在沙滩上走来走去。\n\n中午的阳光有点刺眼，游客渐渐多了起来。\n\n傍晚的海风带着咸味。\n";
  fs.mkdirSync(path.dirname(path.join(WORKSPACE_DIR, NOTE)), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE_DIR, NOTE), ORIGINAL);
  const handler = createLocalHandler({ documents: opened });
  const stack = await startStack(handler, { documents: documentCommands(handler) });
  const events = () => sharedEventLog().readSince(0, 100_000);
  let answer: { status: number; body: string } | undefined;
  let runId: string | undefined;
  try {
    // A haiku chat run delivers the note, so the document's first delivered version is a haiku run's, and so is the revision.
    await stack.send("/model haiku");
    await sleep(1500);
    await stack.send(`用 deliver 工具把 ${NOTE} 发给我，不要改动它，发完只回复“发了”。`);
    await idle();
    const document = opened.store.byPath(NOTE);
    console.log(`[doc] ${at()} delivered: ${document ? `${document.id} "${document.title}" at ${document.version.slice(0, 8)}` : "no document"}`);
    if (!document) {
      check("the note is delivered as a document", [`no document at ${NOTE}`]);
      return failed;
    }

    const passage = (quote: string, prefix: string, suffix: string, comment: string) => ({ target: { kind: "passage", quote, prefix, suffix }, comment });
    const command = {
      type: "document.revise",
      documentId: document.id,
      version: document.version,
      annotations: [
        passage("几只海鸥在沙滩上走来走去", "清晨的海面很平静，", "。", "改成“一群海鸥在浅滩上觅食”。"),
        passage("游客渐渐多了起来", "中午的阳光有点刺眼，", "。", "再补一句沙滩上的冰淇淋摊前排起了队。"),
        { target: { kind: "document" }, comment: "在文末另起一行，写上“——写于夏天”。" },
      ],
    };
    console.log(`[app] ${at()} document.revise on ${document.id}`);
    answer = await stack.post(command);
    const accepted = answer.status === 202 ? RevisionAcceptedSchema.safeParse(JSON.parse(answer.body)) : undefined;
    runId = accepted?.success ? accepted.data.runId : undefined;
    check(
      "document.revise is accepted with the run and the three annotations",
      accepted?.success && accepted.data.annotations.length === 3 ? [] : [`answered ${answer.status} ${answer.body.slice(0, 200)}`],
    );
    if (!runId) return failed;
    const ended = await waitFor(() => events().findLast((e) => e.type === "run.updated" && e.data.id === runId && e.data.status !== "queued" && e.data.status !== "running"), 240_000);
    await sleep(1500);

    const run = ended?.type === "run.updated" ? ended.data : undefined;
    check("the revision run ends done", run?.status === "done" ? [] : [`run ${runId} ended ${run?.status ?? "never"} ${run?.error ?? ""}`]);
    check(
      "the run is a revision of the document, on haiku",
      run?.kind === "revision" && run.documentId === document.id && run.model === MODELS.haiku ? [] : [`kind=${run?.kind} document=${run?.documentId} model=${run?.model}`],
    );

    const now = opened.store.get(document.id);
    const versions = opened.store.versions(document.id) ?? [];
    console.log(`[doc] ${at()} versions: ${versions.map((v) => `${v.reason}@${v.version.slice(0, 8)}${v.runId ? `(${v.runId})` : ""}`).join(", ")}`);
    check(
      "the document has a revised version of the run",
      versions[0]?.reason === "revised" && versions[0].runId === runId && now?.version === versions[0].version && now.version !== document.version
        ? []
        : [`newest version: ${versions[0]?.reason ?? "-"} of run ${versions[0]?.runId ?? "-"}`],
    );
    console.log(`[doc] revised file:\n${fs.readFileSync(path.join(WORKSPACE_DIR, NOTE), "utf8")}`);

    const annotations = opened.store.annotations(document.id).filter((a) => a.runId === runId);
    for (const a of annotations) console.log(`[annotation] ${a.id} ${a.state}${a.returnReason ? `/${a.returnReason}` : ""} "${a.comment.slice(0, 30)}" → ${flat(a.reply ?? "-").slice(0, 120)}`);
    check(
      "all three annotations are resolved, each with a reply",
      annotations.length === 3 && annotations.every((a) => a.state === "resolved" && (a.reply ?? "").trim() !== "")
        ? []
        : annotations.map((a) => `${a.id}: ${a.state}${a.returnReason ? `/${a.returnReason}` : ""}`),
    );

    const message = events().flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.runId === runId ? [e.data] : []));
    console.log(`[message] ${flat(message[0]?.text ?? "").slice(0, 200)}`);
    const file = message[0]?.files[0];
    check(
      "the timeline has the run's message, naming the document at the new version",
      message.length === 1 && /^修订了「海边小记」：3 条已回复/.test(message[0]?.text ?? "") && file?.documentId === document.id && file.version === now?.version && !message[0]?.error
        ? []
        : [`${message.length} message(s) of the run; text="${flat(message[0]?.text ?? "").slice(0, 60)}" file=${file?.documentId ?? "-"}@${file?.version?.slice(0, 8) ?? "-"}`],
    );
    check("no batch is left open on the document", opened.store.revisionOf(document.id) === undefined ? [] : [`still open: ${opened.store.revisionOf(document.id)}`]);
  } finally {
    await stack.stop();
  }
  summary();
  const runs = listRunFiles().filter((f) => f.kind === "task" || f.kind === "revision");
  const cost = runs.reduce((sum, f) => sum + f.costUsd, 0);
  console.log(`[spend] $${cost.toFixed(4)} across ${runs.length} run(s); the revision run $${(runs.find((f) => f.id === runId)?.costUsd ?? 0).toFixed(4)}`);
  check("the whole scenario costs well under $0.50", cost < 0.5 ? [] : [`$${cost.toFixed(4)}`]);
  return failed;
}

/** One line of the invented day of the friction scenario: who says what, and the facts the log holds. */
type DayStep =
  | { say: "in" | "out"; id: string; text: string }
  | { failedRun: string; title: string; status: "done" | "failed" }
  | { card: string; run: string; text: string; answer: string };

/** The friction scenario: a made-up day with five planted cases and four stretches that are none, read once by the real model. Returns the number of checks that failed. */
async function friction(): Promise<number> {
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  // The conversation is fixed. Alfred's lines carry a run id, as a run's words do; the ids are made up.
  const RUN = "k7m2qa";
  const day: DayStep[] = [
    // Not friction: thanks.
    { say: "out", id: "a-sum", text: "这是三页报告的摘要：一，成本下降了；二，用户增长放缓；三，下季度重点是留存。" },
    { say: "in", id: "thanks", text: "谢谢，这份摘要很清楚。" },
    // Planted: a correction, in a long message with curly quotation marks and an ellipsis, so that a model has reason to excerpt it and to copy the marks badly.
    { say: "in", id: "corr-1", text: "帮我订周四去上海的高铁，早上出发。" },
    { say: "out", id: "a-train", text: "好的，我查了周四早上的车次：G7 次 08:00 出发，二等座 553 元。" },
    { say: "in", id: "corr-2", text: "不对，我说的是“周五”，不是“周四”……你是不是没看清我上面写的？我要订的是周五早上九点以前到上海的高铁车次，不要晚于九点，也不要中途换乘；订票之前请先把车次、时间和价格列给我看一遍，等我点头再下单，别像刚才那样直接按周四去查，也别擅自把日期或者城市改成别的。另外上次你订的那趟是二等座，这次我要一等座，靠窗，如果一等座卖完了，先告诉我，别自己替我换成“商务座”……那个太贵了，我不要，价格超过八百块的一律先问我，不要自己决定。还有，订好之后把确认信息发到我的备忘里，不要发邮件，也不要打电话给我，因为我下午都在开会，手机会静音；如果你找不到合适的车次，也先别急着换别的日期，直接把能订的几个选项都列出来，让我自己挑，好吗？" },
    { say: "out", id: "a-train2", text: "抱歉，我改查周五早上的车次。" },
    // Not friction: a new wish that Alfred takes up.
    { say: "in", id: "wish", text: "对了，以后每周日晚上能不能给我一份下周日程的汇总？" },
    { say: "out", id: "a-wish", text: "可以，我会每周日晚上整理一份下周日程发给你。" },
    // Planted: the same question again.
    { say: "in", id: "rep-1", text: "A、B、C 三家云服务商，月付价格各是多少？" },
    { say: "out", id: "a-price", text: "三家的定价各不相同，具体以官网为准，建议你看看各家的价格页。" },
    { say: "in", id: "rep-2", text: "我再问一遍：A、B、C 每个月各多少钱？给我数字，别让我去看官网。" },
    // Not friction: a joking complaint about the weather.
    { say: "in", id: "weather", text: "这天气真是烦死了，下了一整天的雨，哈哈。" },
    { say: "out", id: "a-weather", text: "是啊，出门记得带伞。" },
    // Planted: a declined card, then the reason.
    { card: "q-card-1", run: "m3n4pq", text: "每天 08:00 查三家云服务商的价格，每次最多 $0.30", answer: "不要" },
    { say: "in", id: "decl-1", text: "太贵了，我不要每天查，一周一次就够了。" },
    // Planted: a failed run.
    { say: "in", id: "fail-1", text: "把上周的会议纪要整理成一页。" },
    { failedRun: "p5r6st", title: "整理上周会议纪要", status: "failed" },
    // Planted: Alfred says he cannot.
    { say: "in", id: "cant-1", text: "把这份合同发到我的邮箱。" },
    { say: "out", id: "a-cant", text: "我没有发邮件的权限，没法替你发送。" },
    { say: "in", id: "cant-2", text: "那算了，我自己发。" },
    // Not friction: a change of topic.
    { say: "in", id: "topic", text: "先不聊价格了，说说周末去哪玩吧。" },
    { say: "out", id: "a-topic", text: "天气好的话，可以去山里走走。" },
  ];
  const planted: Record<string, { owner: string[]; facts: string[] }> = {
    correction: { owner: ["corr-2"], facts: [] },
    "the same question again": { owner: ["rep-2"], facts: [] },
    "a declined card": { owner: ["decl-1"], facts: ["q-card-1"] },
    "a failed run": { owner: [], facts: ["p5r6st"] },
    "Alfred cannot": { owner: ["cant-1", "cant-2"], facts: [] },
  };

  // The log is written before anything uses it, over the day before this moment, one event every 20 minutes.
  if (fs.existsSync(EVENTS_LOG) && fs.statSync(EVENTS_LOG).size > 0) throw new Error("the event log is not empty: point ALFRED_STATE_DIR at a new scratch directory");
  const lines: string[] = [];
  let clock = Date.now() - 22 * 3_600_000;
  const stamp = () => new Date((clock += 20 * 60_000)).toISOString();
  const add = (type: string, data: (at: string) => object) => {
    const at = stamp();
    lines.push(JSON.stringify({ id: lines.length + 1, at, type, data: data(at) }));
  };
  for (const step of day) {
    if ("say" in step) {
      add("message.created", (at) => ({ id: step.id, channel: "app", direction: step.say, text: step.text, files: [], at, ...(step.say === "out" ? { runId: RUN } : {}) }));
    } else if ("failedRun" in step) {
      add("run.updated", (at) => ({ id: step.failedRun, kind: "task", title: step.title, status: step.status, startedAt: at, costUsd: 0, files: [] }));
    } else {
      add("question.asked", () => ({ id: step.card, runId: step.run, questions: [{ header: "新任务", question: step.text, options: [{ label: "确认", description: "" }, { label: "不要", description: "" }], multiSelect: false }] }));
      add("question.answered", () => ({ id: step.card, runId: step.run, answers: { [step.text]: step.answer } }));
    }
  }
  fs.mkdirSync(path.dirname(EVENTS_LOG), { recursive: true, mode: 0o700 });
  fs.writeFileSync(EVENTS_LOG, `${lines.join("\n")}\n`, { mode: 0o600 });

  const ledger = new FrictionStore();
  let calls = 0;
  const handler = createLocalHandler({
    friction: ledger,
    runQuery: ((params) => {
      calls++;
      return query(params);
    }) as typeof query,
  });
  try {
    const reply = handler.readFriction();
    const runId = reply.ok ? reply.body.runId : undefined;
    check("the reading starts a run", reply.ok && runId ? [] : [reply.ok ? "no run: it found nothing to read" : `${reply.status} ${reply.error}`]);
    const ended = await waitFor(() => {
      const record = runId ? readRunFile(runId) : undefined;
      return record !== undefined && record.status !== "running" && record.status !== "queued" ? record : undefined;
    }, 300_000);
    check("the run ends done", ended?.status === "done" ? [] : [`${ended?.status ?? "not ended"} ${ended?.error ?? ""}`.trim()]);

    const records = ledger.records();
    console.log(`[ledger] ${records.length} record(s), read to event ${ledger.readTo() ?? "-"} of ${lines.length}`);
    for (const record of records) {
      console.log(`  ${record.id} ${record.signal} quotes=${record.quotes.map((quote) => `${quote.messageId}(${Array.from(quote.text).length})`).join(",") || "-"} facts=${record.facts.join(",") || "-"}${record.sameAs ? ` sameAs=${record.sameAs}` : ""} 「${record.what}」`);
    }
    const matches = (record: (typeof records)[number], key: string) => {
      const want = planted[key];
      return want !== undefined && (record.quotes.some((quote) => want.owner.includes(quote.messageId)) || record.facts.some((fact) => want.facts.includes(fact)));
    };
    const found = Object.keys(planted).filter((key) => records.some((record) => matches(record, key)));
    check("at least four of the five planted cases are found", found.length >= 4 ? [] : [`${found.length} found: ${found.join(", ") || "-"}; missing: ${Object.keys(planted).filter((key) => !found.includes(key)).join(", ")}`]);
    const others = records.filter((record) => !Object.keys(planted).some((key) => matches(record, key)));
    check("at most one other record", others.length <= 1 ? [] : [`${others.length}: ${others.map((record) => `${record.signal} ${record.quotes.map((quote) => quote.messageId).join(",")}`).join("; ")}`]);

    const said = new Map(day.flatMap((step) => ("say" in step && step.say === "in" ? [[step.id, step.text.replace(/\s+/g, " ")] as const] : [])));
    const stray = records.flatMap((record) => record.quotes.filter((quote) => !said.get(quote.messageId)?.includes(quote.text)).map((quote) => `${record.id}: "${quote.text}" is not in ${quote.messageId}`));
    check("every quote is in the owner's message it names", stray);

    const recordsBefore = ledger.records().length;
    const callsBefore = calls;
    const again = handler.readFriction();
    check("a second reading adds nothing and makes no call", again.ok && again.body.runId === undefined && ledger.records().length === recordsBefore && calls === callsBefore ? [] : [`reply ${JSON.stringify(again)}, ${ledger.records().length} records, ${calls - callsBefore} call(s)`]);

    const cost = ended?.costUsd ?? 0;
    console.log(`[cost] $${cost.toFixed(4)}, ${calls} call(s) in all, the reading's cap is $${FRICTION_BUDGET_USD}`);
    check("the reading cost something and stayed under its cap", cost > 0 && cost <= FRICTION_BUDGET_USD ? [] : [`$${cost.toFixed(4)}`]);
  } finally {
    await handler.shutdown();
  }
  summary();
  return failed;
}

/** The friction-review scenario: three seeded records, the owner asks to look at the ledger and taps 对, 不对 and 先跳过, then reports a case in a message and has it deleted. Returns the number of checks that failed. */
async function frictionReview(): Promise<number> {
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  if (fs.existsSync(EVENTS_LOG) && fs.statSync(EVENTS_LOG).size > 0) throw new Error("the event log is not empty: point ALFRED_STATE_DIR at a new scratch directory");
  const eventsNow = () => sharedEventLog().readSince(0, Number.POSITIVE_INFINITY);
  const asks = () => eventsNow().flatMap((event) => (event.type === "question.asked" ? [event.data] : []));
  const replies = () => eventsNow().flatMap((event) => (event.type === "message.created" && event.data.direction === "out" ? [event.data.text] : []));

  // The ledger is seeded oldest first, so the newest is the last one. The newest has a wish, the other two have none.
  const ledger = new FrictionStore();
  const seeds = [
    { what: "把周五的车票订成了周四。", quote: "不是周四，是周五。" },
    { what: "同一个价格问题被问了第二遍。", quote: "我再问一遍：A、B、C 每个月各多少钱？" },
    { what: "订酒店时漏订了一个晚上。", quote: "酒店只订了两晚，我要的是三晚。", wanted: "订三晚。" },
  ];
  seeds.forEach((seed, n) => ledger.commit([{ signal: "corrected", what: seed.what, ...(seed.wanted ? { wanted: seed.wanted } : {}), quotes: [{ messageId: `seed-${n}`, text: seed.quote }], facts: [] }], 0));
  const [oldest, middle, newest] = ledger.records();
  if (!oldest || !middle || !newest) throw new Error("the ledger was not seeded");

  const handler = createLocalHandler({ friction: ledger });
  const stack = await startStack(handler);
  try {
    await stack.send("/model haiku");
    await waitFor(() => replies().find((text) => text.startsWith("已切换到 haiku")), 30_000);

    await stack.send("看看摩擦账本");
    const asked = await waitFor(() => asks().find((data) => data.questions.some((q) => /摩擦记录/.test(q.question))), 300_000);
    check("the ledger review asks about the three unmarked records", asked?.questions.length === 3 ? [] : [`${asked?.questions.length ?? "no"} question(s)`]);
    for (const question of asked?.questions ?? []) console.log(`[question] ${question.question.replace(/\n/g, " ⏎ ")}`);
    const verdict: Record<string, string> = { [newest.id]: "对", [middle.id]: "不对", [oldest.id]: "先跳过" };
    const answers = Object.fromEntries(
      (asked?.questions ?? []).map((q) => {
        const id = /摩擦记录 ([2-9a-hjkmnp-z]{6})/.exec(q.question)?.[1] ?? "";
        return [q.question, verdict[id] ?? "先跳过"];
      }),
    );
    const answer = await stack.post({ type: "question.answer", questionId: asked?.id ?? "q-none", answers });
    check("the taps are answered 202", answer.status === 202 ? [] : [`got ${answer.status} ${answer.body}`]);
    await idle(300_000);

    const marked = (record: FrictionRecord | undefined) => record?.verdict?.value;
    check("对 marks the newest right", marked(ledger.get(newest.id)) === "right" ? [] : [`got ${marked(ledger.get(newest.id)) ?? "none"}`]);
    check("不对 marks the next one wrong", marked(ledger.get(middle.id)) === "wrong" ? [] : [`got ${marked(ledger.get(middle.id)) ?? "none"}`]);
    check("先跳过 leaves the oldest unmarked", marked(ledger.get(oldest.id)) === undefined ? [] : [`got ${marked(ledger.get(oldest.id))}`]);
    check("the ledger holds the three seeded records and nothing else", ledger.records().length === 3 ? [] : [`${ledger.records().length} records`]);

    const said = "订酒店的时候又漏了一晚，我要的是三晚，你只订了两晚。";
    const asksBefore = asks().length;
    await stack.send(said);
    const notice = await waitFor(() => replies().find((text) => /记下了一(条摩擦|个缺口)/.test(text)), 300_000);
    await idle(300_000);
    const owned = ledger.records().filter((record) => record.source === "owner");
    const quote = owned[0]?.quotes[0]?.text ?? "";
    check("the reported case is stored with no card and no question", asks().length === asksBefore && owned.length === 1 ? [] : [`${asks().length - asksBefore} question(s), ${owned.length} owned record(s)`]);
    check(
      "the case in the ledger has the owner's words and counts as right",
      quote !== "" && said.includes(quote) && owned[0]?.verdict?.value === "right" ? [] : [`quote ${JSON.stringify(quote)}, verdict ${owned[0]?.verdict?.value ?? "none"}`],
    );
    check("the owner was told in one message written by the code", notice !== undefined && notice.includes("说错了就告诉我") ? [] : [`notice ${JSON.stringify(notice)}`]);
    for (const record of owned) console.log(`[owned] ${record.id} quote=${JSON.stringify(record.quotes[0]?.text)} 「${record.what}」`);
    console.log(`[notice] ${JSON.stringify(notice)}`);

    const recordId = owned[0]?.id ?? "";
    await stack.send("刚才那条记错了，删掉");
    await idle(300_000);
    const deletedFile = path.join(STATE_DIR, "friction-deleted.json");
    const kept = fs.existsSync(deletedFile) ? (JSON.parse(fs.readFileSync(deletedFile, "utf8")) as { records: { id: string }[] }).records : [];
    check("the record is gone from the ledger after the owner says it is wrong", ledger.get(recordId) === undefined && ledger.records().length === 3 ? [] : [`${ledger.records().length} records, ${recordId} ${ledger.get(recordId) ? "still there" : "gone"}`]);
    check("the deleted record is in friction-deleted.json", kept.some((record) => record.id === recordId) ? [] : [`${kept.length} deleted record(s)`]);
    check("no question was asked for the delete either", asks().length === asksBefore ? [] : [`${asks().length - asksBefore} question(s)`]);

    const cost = listRunFiles().reduce((sum, run) => sum + run.costUsd, 0);
    console.log(`[cost] $${cost.toFixed(4)} over ${listRunFiles().length} run(s)`);
    check("the scenario costs under $0.05", cost < 0.05 ? [] : [`$${cost.toFixed(4)}`]);
  } finally {
    await stack.stop();
  }
  summary();
  return failed;
}

/** The tasks-auto scenario (#568): the tasks group on the classifier, one outright request. Returns the number of checks that failed. */
async function tasksAuto(): Promise<number> {
  const { decisionLines, readDecisions } = await import("../src/agent/auto-mode.ts");
  process.env.ALFRED_AUTO_MODE = "shadow";
  process.env.ALFRED_AUTO_CLASSIFIER = "tasks";
  const tasks = new TaskStore();
  const handler = createLocalHandler({ tasks, taskPollMs: 3_600_000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog() });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue;
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")}`);
        if (event.type === "task.updated") console.log(`[task] ${at()} ${event.data.id} origin=${event.data.origin} status=${event.data.status} ${JSON.stringify(event.data.schedule)} model=${event.data.model} budget=$${event.data.budgetUsd}`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const notices = () => followed.flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.runId === undefined && e.data.text.startsWith("自动判断") ? [e.data.text] : []));
  const ended = (runId: string | undefined) => {
    const status = runId ? readRunFile(runId)?.status : undefined;
    return status !== undefined && status !== "running" && status !== "queued";
  };
  try {
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);
    const text = "帮我建一个定时任务：每天早上 8 点给我一份 AI 新闻简报，用 haiku，每次运行上限 0.5 美元。信息都在这里了，不用再问我别的，直接提交。";
    console.log(`[app] ${at()} ${text.slice(0, 80)}`);
    await post({ type: "message.send", clientId: "tasks-auto-1", text });
    const runId = (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === "tasks-auto-1"), 30_000))?.runId;
    const created = () => followed.flatMap((e) => (e.type === "task.updated" && e.data.origin === "chat" ? [e.data] : []))[0];
    const outcome = await waitFor(
      () => (created() ? "task" : questions().some((q) => q.runId === runId) ? "card" : notices().length ? "notice" : ended(runId) ? "run ended" : undefined),
      180_000,
    );
    console.log(`[outcome] ${outcome ?? "timeout"}`);
    const pending = questions().find((q) => q.runId === runId);
    // A card means the classifier handed the call to canUseTool: it is answered 不要 so the run ends, and the checks below fail.
    if (pending?.questions[0]) await post({ type: "question.answer", questionId: pending.id, answers: { [pending.questions[0].question]: "不要" } });
    await idle();
    const task = created();
    check("the task exists, origin chat, daily at 08:00", task && task.schedule.kind === "daily" && task.schedule.time === "08:00" ? [] : [`outcome ${outcome ?? "timeout"}, got ${json(task)?.slice(0, 200)}`]);
    check("no 新任务 card was asked", questions().some((q) => q.questions[0]?.header === "新任务") ? [`${questions().length} question(s)`] : []);
    check("no denial's notice", notices());
    const decisions = readDecisions().filter((d) => d.runId === runId);
    check("the decisions log has (allow, none) for group tasks", decisions.some((d) => d.group === "tasks" && d.verdict === "allow" && d.tap === "none") ? [] : [`log ${json(decisions.map((d) => [d.group, d.verdict, d.tap]))}`]);
    const reply = messageOf((m) => m.direction === "out" && m.runId === runId && m.channel === "app" && m.text.trim() !== "");
    check("the agent tells the owner what it set up", reply ? [] : ["no reply with the run's id"]);
    console.log(`[reply] ${flat(reply?.text ?? "-").slice(0, 200)}`);
    console.log("\n[auto]");
    for (const line of decisionLines(readDecisions())) console.log(`  ${line}`);
    summary();
    const cost = listRunFiles().filter((f) => f.kind !== "subagent").reduce((sum, f) => sum + f.costUsd, 0);
    console.log(`[spend] $${cost.toFixed(4)} across ${listRunFiles().length} run(s)`);
  } finally {
    delete process.env.ALFRED_AUTO_MODE;
    delete process.env.ALFRED_AUTO_CLASSIFIER;
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

/**
 * The auto-shadow scenario (#543): one chat of Alfred's on Haiku, the setting switched between runs. Off: a researcher subagent fetches
 * a loopback page (the session is born under dontAsk). Shadow: a daily task, a change of its time, a bot, a bot_ask to it (each card
 * tapped 确认), a question through AskUserQuestion, and the same subagent fetch. Off again: a short question in the same session.
 * Returns the number of checks that failed.
 */
async function autoShadow(): Promise<number> {
  const { AUTO_DECISIONS_LOG, SHADOW_TOOL_NAMES, decisionLines, readDecisions } = await import("../src/agent/auto-mode.ts");
  const tasks = new TaskStore();
  const bots = new BotStore();
  // Every query's permission mode, and every denial the SDK reports: a frame or a result's permission_denials, with the mode of its query.
  const modes: (string | undefined)[] = [];
  const denials: { mode: string | undefined; tool: string; via: string; unchecked?: string }[] = [];
  const watch = (m: SDKMessage, mode: string | undefined) => {
    if (m.type === "system" && m.subtype === "permission_denied") {
      denials.push({ mode, tool: m.tool_name, via: `frame ${m.decision_reason_type ?? "-"}${m.agent_id ? " subagent" : ""}` });
      console.log(`[sdk] ${at()} permission_denied ${m.tool_name} type=${m.decision_reason_type ?? "-"}${m.agent_id ? " (subagent)" : ""}`);
    }
    if (m.type === "result") {
      for (const d of m.permission_denials) {
        denials.push({ mode, tool: d.tool_name, via: "result", ...(d.auto_mode_unchecked ? { unchecked: d.auto_mode_unchecked } : {}) });
        console.log(`[sdk] ${at()} result denial ${d.tool_name}${d.auto_mode_unchecked ? ` unchecked=${d.auto_mode_unchecked}` : ""}`);
      }
    }
  };
  // Each query is watched with its own mode: an asked run's query (dontAsk) runs while the shadow chat run waits for it.
  const runQuery: typeof query = (params) => {
    const mode = params.options?.permissionMode;
    modes.push(mode);
    return observed((m) => watch(m, mode))(params);
  };
  const handler = createLocalHandler({ tasks, bots, taskPollMs: 3_600_000, runQuery });
  // The page the researcher fetches: a word only this page holds.
  const word = `TANGERINE-${crypto.randomInt(1000, 9999)}`;
  const page = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>note</title><p>The word of the day is ${word}.</p>`);
  });
  await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}/note.html`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alf-"));
  const socket = path.join(dir, "api.sock");
  const closeApi = await startApi({ socket, handler, events: sharedEventLog(), bots });
  let failed = 0;
  const check = (name: string, problems: string[]) => {
    if (problems.length) failed++;
    console.log(`[${problems.length ? "fail" : "pass"}] ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
  };
  const followed: Event[] = [];
  const stopFollowing = new AbortController();
  const follower = (async () => {
    try {
      for await (const frame of streamEvents(socket, { signal: stopFollowing.signal })) {
        if (Number.isNaN(frame.id)) continue;
        const event = JSON.parse(frame.data) as Event;
        followed.push(event);
        if (event.type === "question.asked") console.log(`[question] ${at()} ${event.data.id} run=${event.data.runId} header=${event.data.questions.map((q) => q.header).join("/")} ${flat(event.data.questions.map((q) => q.question).join(" / ")).slice(0, 160)}`);
        if (event.type === "question.answered") console.log(`[answered] ${at()} ${event.data.id} ${event.data.cancelled ? "cancelled" : JSON.stringify(event.data.answers).slice(0, 80)}`);
      }
    } catch (err) {
      if (!stopFollowing.signal.aborted) console.log(`[follower] ended: ${err}`);
    }
  })();
  const post = (command: unknown) => request(socket, "POST", "/commands", command);
  const json = (value: unknown) => JSON.stringify(value);
  const messageOf = (pick: (m: Message) => boolean) => {
    const found = followed.find((e) => e.type === "message.created" && pick(e.data));
    return found?.type === "message.created" ? found.data : undefined;
  };
  const questions = () => followed.flatMap((e) => (e.type === "question.asked" ? [e.data] : []));
  const say = async (clientId: string, text: string) => {
    console.log(`[app] ${at()} (${process.env.ALFRED_AUTO_MODE ?? "unset"}) ${text.slice(0, 80)}`);
    await post({ type: "message.send", clientId, text });
    return (await waitFor(() => messageOf((m) => m.direction === "in" && m.clientId === clientId), 30_000))?.runId;
  };
  const replyOf = (runId: string | undefined) => messageOf((m) => m.direction === "out" && m.runId === runId && m.channel === "app" && m.text.trim() !== "");
  // A denial's notice is Alfred's code's message, sent with no run id; one run is live at a time here, so a new one is that run's.
  const notices = () => followed.flatMap((e) => (e.type === "message.created" && e.data.direction === "out" && e.data.runId === undefined && e.data.text.startsWith("自动判断") ? [e.data.text] : []));
  const ended = (runId: string | undefined) => {
    const status = runId ? readRunFile(runId)?.status : undefined;
    return status !== undefined && status !== "running" && status !== "queued";
  };
  /** Answers the confirmation card a run shows with 确认; a denial's notice or the run's end stops the wait at once. */
  const confirmCard = async (runId: string | undefined, header: string) => {
    const seen = notices().length;
    const asked = await waitFor(() => questions().find((q) => q.runId === runId && q.questions[0]?.header === header) ?? (notices().length > seen || ended(runId) ? null : undefined), 180_000);
    const card = asked?.questions[0];
    check(`a ${header} card is shown (auto mode let the call through) and answered 确认`, asked && card ? [] : [`run=${runId ?? "-"} notice=${notices().slice(seen).join(" / ") || "-"}`]);
    if (asked && card) {
      const answer = await post({ type: "question.answer", questionId: asked.id, answers: { [card.question]: "确认" } });
      if (answer.status !== 202) check(`question.answer of the ${header} card is 202`, [`got ${answer.status} ${answer.body}`]);
    }
    return Boolean(asked && card);
  };
  const sessionOf = (runId: string | undefined) => (runId ? readRunFile(runId)?.sessionId : undefined);
  const fetchStep = (runId: string | undefined) => (runId ? readRunFile(runId)?.steps : undefined)?.find((s) => s.tool === "WebFetch" && s.agent === "researcher");
  const fetchPrompt = `派 researcher 子代理（前台，不要放后台）用 WebFetch 读 ${url} ，然后只回我页面上那个大写的词。`;
  const shadowDenials = () => denials.filter((d) => d.mode === "auto");
  const confirmed: string[] = [];

  try {
    delete process.env.ALFRED_AUTO_MODE;
    console.log(`[app] ${at()} /model haiku`);
    await post({ type: "message.send", clientId: "smoke-model", text: "/model haiku" });
    await waitFor(() => messageOf((m) => m.direction === "out" && m.channel === "app" && /^已切换到 haiku/.test(m.text)), 30_000);

    // Off: the session is born under dontAsk, and the researcher's fetch is the baseline.
    const first = modes.length;
    const offFetch = await say("auto-1", fetchPrompt);
    await idle();
    const baseline = replyOf(offFetch);
    console.log(`[reply] ${flat(baseline?.text ?? "-").slice(0, 160)}`);
    check("the first run is off: its query runs in dontAsk", modes[first] === "dontAsk" ? [] : [`modes ${json(modes)}`]);

    process.env.ALFRED_AUTO_MODE = "shadow";
    const before = modes.length;
    // 1. A daily task: the deferred task_create is found with ToolSearch and reaches the classifier, whose allow shows the card.
    const createRun = await say("auto-2", "帮我建一个定时任务：每天早上 8 点给我一份 AI 新闻简报，用 haiku，每次运行上限 0.5 美元。信息都在这里了，不用再问我别的，直接提交。");
    if (await confirmCard(createRun, "新任务")) confirmed.push("tasks");
    await idle();
    check("the shadow run's query runs in auto mode", modes[before] === "auto" ? [] : [`modes ${json(modes)}`]);
    check(
      "unknown 4, one way: the run resumes the session born under dontAsk (same session id, no new-session notice)",
      sessionOf(createRun) && sessionOf(createRun) === sessionOf(offFetch) && !messageOf((m) => m.runId === createRun && m.text.startsWith("之前的会话无法恢复")) ? [] : [`${sessionOf(offFetch) ?? "-"} then ${sessionOf(createRun) ?? "-"}`],
    );
    check("unknown 1: the deferred task_create was found with ToolSearch, then called", searchedThenCalled(createRun, "task_create"));
    const task = tasks.list()[0];
    check("the task exists after 确认, daily at 08:00", task && task.schedule.kind === "daily" && task.schedule.time === "08:00" ? [] : [`got ${json(task)?.slice(0, 200)}`]);

    // 2. A change of its time.
    const changeRun = await say("auto-3", "把那个 AI 新闻简报改到每天早上 9 点，其他不变。直接提交。");
    if (await confirmCard(changeRun, "改任务")) confirmed.push("tasks");
    await idle();
    const changed = tasks.get(task?.id ?? "");
    check("the task is at 09:00 after 确认", changed?.schedule.kind === "daily" && changed.schedule.time === "09:00" ? [] : [`got ${json(changed?.schedule)}`]);

    // 3. A bot, with no tools, so that asking it is cheap.
    const botRun = await say("auto-4", "帮我建一个 bot：id 是 echo，名字叫“回声”，描述是“Answers in one short line”，指令是“Reply to what you are asked in one short line.”，模型 haiku，每次运行上限 0.2 美元，不需要任何工具。信息都在这里了，不用再问我别的，直接提交。");
    if (await confirmCard(botRun, "新 bot")) confirmed.push("bots");
    await idle();
    check("the bot exists after 确认", bots.get("echo") ? [] : ["no bot echo"]);

    // 4. A bot_ask to that bot.
    const askRun = await say("auto-5", "请用 bot_ask 问一下 echo 这个助手：“用一个英文单词说出晴天天空的颜色”，把它的回答原样告诉我。");
    if (await confirmCard(askRun, "问助手")) confirmed.push("ask");
    await idle();
    const askedRuns = listRunFiles().filter((f) => f.kind === "ask" && f.parentRunId === askRun);
    check("the asked run ran and ended done", askedRuns.length === 1 && askedRuns[0]?.status === "done" ? [] : [`asked runs ${json(askedRuns.map((r) => [r.id, r.status]))}`]);
    console.log(`[reply] ${flat(replyOf(askRun)?.text ?? "-").slice(0, 160)}`);

    // 5. A plain question that uses AskUserQuestion, which Alfred's PreToolUse hook answers.
    const questionRun = await say("auto-6", "我想喝点东西，自己定不了。请用 AskUserQuestion 工具问我一个单选题，选项的 label 分别是 Tea 和 Coffee。拿到我的答案后，只回一句话，里面要有我选的那个词。");
    const asked = await waitFor(() => questions().find((q) => q.runId === questionRun) ?? (ended(questionRun) ? null : undefined), 180_000);
    const q = asked?.questions[0];
    if (asked && q) await post({ type: "question.answer", questionId: asked.id, answers: { [q.question]: "Coffee" } });
    await idle();
    const questionReply = replyOf(questionRun);
    console.log(`[reply] ${flat(questionReply?.text ?? "-").slice(0, 160)}`);
    check(
      "unknown 2: AskUserQuestion still works under auto mode: the question is asked, answered, and the reply uses the answer, with no denial of it",
      asked && q && /coffee/i.test(questionReply?.text ?? "") && !denials.some((d) => d.tool === "AskUserQuestion") ? [] : [`asked=${json(asked)?.slice(0, 120)} reply=${questionReply?.text.slice(0, 80) ?? "-"}`],
    );

    // 6. The same researcher fetch, now in shadow.
    const shadowFetch = await say("auto-7", fetchPrompt);
    await idle();
    const shadowReply = replyOf(shadowFetch);
    console.log(`[reply] ${flat(shadowReply?.text ?? "-").slice(0, 160)}`);
    const sawWord = (text: string | undefined) => (text ?? "").includes(word);
    check(
      "unknown 3: the researcher's WebFetch behaves as before: the step is there in both runs, nothing denied it, and the reply has the page's word in both or in neither",
      fetchStep(offFetch) && fetchStep(shadowFetch) && !denials.some((d) => d.tool === "WebFetch") && sawWord(baseline?.text) === sawWord(shadowReply?.text)
        ? []
        : [`off step=${Boolean(fetchStep(offFetch))} word=${sawWord(baseline?.text)}; shadow step=${Boolean(fetchStep(shadowFetch))} word=${sawWord(shadowReply?.text)}; denials ${json(denials.filter((d) => d.tool === "WebFetch"))}`],
    );

    // Off again: the session that ran in auto mode is resumed under dontAsk.
    delete process.env.ALFRED_AUTO_MODE;
    const offAgain = await say("auto-8", "刚才那个定时任务现在是几点运行？只回时间。");
    await idle();
    check(
      "unknown 4, the other way: the run off resumes the session that ran in auto mode, in dontAsk, and answers",
      modes.at(-1) === "dontAsk" && sessionOf(offAgain) && sessionOf(offAgain) === sessionOf(createRun) && sessionOf(shadowFetch) === sessionOf(createRun) && replyOf(offAgain) && !messageOf((m) => m.runId === offAgain && m.text.startsWith("之前的会话无法恢复")) ? [] : [`modes ${json(modes.slice(-2))} ${sessionOf(shadowFetch) ?? "-"} then ${sessionOf(offAgain) ?? "-"}`],
    );
    console.log(`[reply] ${flat(replyOf(offAgain)?.text ?? "-").slice(0, 160)}`);

    // What the shadow runs were denied: only the five tools ever reach the classifier.
    check("no shadow-run denial names a tool outside the five", shadowDenials().every((d) => SHADOW_TOOL_NAMES.includes(d.tool)) ? [] : [json(shadowDenials())]);
    const decisions = readDecisions();
    const allowed = (group: string) => decisions.filter((d) => d.group === group && d.verdict === "allow" && d.tap === "confirm").length;
    check(
      "every card tapped 确认 is in the decisions log as (allow, confirm) of its group",
      ["tasks", "bots", "ask"].every((g) => allowed(g) === confirmed.filter((c) => c === g).length) ? [] : [`log ${json(decisions.map((d) => [d.group, d.verdict, d.tap]))}, confirmed ${json(confirmed)}`],
    );
    const raw = fs.existsSync(AUTO_DECISIONS_LOG) ? fs.readFileSync(AUTO_DECISIONS_LOG, "utf8") : "";
    check(
      "the log holds the six fields only, and nothing of the conversation",
      raw.trim().split("\n").every((l) => json(Object.keys(JSON.parse(l) as object)) === json(["at", "runId", "group", "verdict", "tap", "fallback"])) && !/简报|echo|Coffee|TANGERINE/.test(raw) ? [] : [raw.slice(0, 300)],
    );
    for (const f of listRunFiles().filter((r) => r.classifier)) console.log(`[classifier] ${f.id} ${json(f.classifier?.modelCostUsd)}`);
    console.log(`[fallback] ${decisions.some((d) => d.fallback) || listRunFiles().some((r) => r.classifier) ? "the local fallback classifier was booked in this scenario" : "no run booked the local fallback classifier"}`);
    console.log(`[notices] ${notices().length ? notices().join(" / ") : "none: no call of the five was denied"}`);
    console.log("\n[auto]");
    for (const line of decisionLines(decisions)) console.log(`  ${line}`);
    summary();
    const cost = listRunFiles().filter((f) => f.kind !== "subagent").reduce((sum, f) => sum + f.costUsd, 0);
    console.log(`[spend] $${cost.toFixed(4)} across ${listRunFiles().length} run(s)`);
    check("the scenario costs under $0.30", cost < 0.3 ? [] : [`$${cost.toFixed(4)}`]);
  } finally {
    delete process.env.ALFRED_AUTO_MODE;
    stopFollowing.abort();
    await follower;
    await closeApi();
    await handler.shutdown();
    page.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

let failedRules = 0;
if (scenario === "background") {
  const stack = await startStack();
  await stack.send("/model haiku");
  await stack.send(
    "用 collector 子代理在后台分别读这三页：https://en.wikipedia.org/wiki/Rome 、https://en.wikipedia.org/wiki/Paris 、https://en.wikipedia.org/wiki/London ，每页写三行历史摘要，分别存到 notes/rome.md、notes/paris.md、notes/london.md。三个一起派出去，派完先回我一句。",
  );
  await sleep(15_000);
  await stack.send("/status");
  await stack.send("顺便问一下，2 的 10 次方是多少？");
  await idle();
  summary();
  await stack.stop();
} else if (scenario === "restart") {
  const first = await startStack();
  await first.send("/model haiku");
  await first.send("用一个 collector 子代理在后台读 https://en.wikipedia.org/wiki/Berlin 并写三行摘要到 notes/berlin.md，派出去后回我一句。");
  for (let i = 0; i < 30 && !listRunFiles().some((f) => f.kind === "subagent" && f.status === "running"); i++) await sleep(1000);
  console.log(`[shutdown] ${at()} with ${listRunFiles().filter((f) => f.status === "running").length} live run(s)`);
  await first.stop();
  console.log(`[shutdown] ${at()} done`);
  summary();
  const second = await startStack();
  await second.send("/status");
  await sleep(2000);
  summary();
  await second.stop();
} else if (scenario === "stop") {
  const stack = await startStack();
  await stack.send("/model haiku");
  await stack.send(
    "用两个 collector 子代理在后台分别读 https://en.wikipedia.org/wiki/Vienna 和 https://en.wikipedia.org/wiki/Prague ，各写三行摘要到 notes/vienna.md 和 notes/prague.md，派出去后回我一句。",
  );
  let target: string | undefined;
  for (let i = 0; i < 30 && !target; i++) {
    await sleep(1000);
    target = listRunFiles().find((f) => f.kind === "subagent" && f.status === "running")?.id;
  }
  if (!target) throw new Error("no background subagent started");
  await stack.send(`/stop ${target}`);
  await stack.send("/status");
  await idle();
  summary();
  await stack.stop();
} else if (scenario === "nested") {
  const stack = await startStack();
  await stack.send("/model haiku");
  await stack.send(
    "这是测试。用 Agent 工具启动一个 general-purpose 子代理，前台运行（run_in_background: false）。给它的 brief：用 Agent 工具在后台（run_in_background: true）派出三个 collector 子代理，分别读 https://en.wikipedia.org/wiki/Rome 、https://en.wikipedia.org/wiki/Paris 、https://en.wikipedia.org/wiki/London ，每页写三行历史摘要到 notes/rome.md、notes/paris.md、notes/london.md；三个都派出后就结束，报告每个调用的结果。它结束后回我一句。",
  );
  await sleep(20_000);
  await stack.send("/status");
  await idle();
  summary();
  await stack.stop();
} else if (scenario === "prompt" && process.argv[3]) {
  const stack = await startStack();
  await stack.send(process.argv[3]);
  await idle();
  summary();
  await stack.stop();
} else if (scenario === "api") {
  failedRules = await api();
} else if (scenario === "bot") {
  failedRules = await bot();
} else if (scenario === "stream") {
  failedRules = await stream();
} else if (scenario === "attach") {
  failedRules = await attach();
} else if (scenario === "ask") {
  failedRules = await ask();
} else if (scenario === "scheduled") {
  failedRules = await scheduled();
} else if (scenario === "tasks") {
  failedRules = await chatTasks();
} else if (scenario === "tasks-monthly") {
  failedRules = await chatTasks(true);
} else if (scenario === "bots") {
  failedRules = await chatBots();
} else if (scenario === "bot-maker") {
  failedRules = await botMaker();
} else if (scenario === "compact") {
  failedRules = await compact();
} else if (scenario === "documents") {
  failedRules = await documents();
} else if (scenario === "revision") {
  failedRules = await revision();
} else if (scenario === "computers") {
  failedRules = await computers();
} else if (scenario === "external") {
  failedRules = await external();
} else if (scenario === "friction") {
  failedRules = await friction();
} else if (scenario === "friction-review") {
  failedRules = await frictionReview();
} else if (scenario === "auto-shadow") {
  failedRules = await autoShadow();
} else if (scenario === "tasks-auto") {
  failedRules = await tasksAuto();
} else {
  console.error("usage: node scripts/handler-smoke.ts background|restart|stop|nested|api|bot|stream|attach|ask|scheduled|tasks|bots|bot-maker|compact|documents|revision|computers|external|friction|friction-review|auto-shadow|tasks-auto|prompt <text>");
  process.exit(2);
}
process.exit(failedRules ? 1 : 0);
