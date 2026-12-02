import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// store.ts reads this at import time, so set it before loading the module under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-runs-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EVENTS_LOG, EventLog } = await import("./events.ts");
const {
  RUNS_LOG,
  RUN_FILES_DIR,
  RunRecorder,
  STATUS_FILE,
  findRun,
  markLostRuns,
  newRunId,
  pruneRunFiles,
  readRunFile,
  RunMemorySampler,
  readRunLog,
  runIdCandidates,
  startHeartbeat,
  stepDetail,
} = await import("./runs.ts");

const MB = 1024 * 1024;

/** A memory reader the test sets, and a clock that keeps its timers in a map the test ticks by hand. */
function memoryHarness(initial: { rssBytes: number; cgroupBytes?: number }) {
  const state = { current: initial, reads: 0 };
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const lines: string[] = [];
  const sampler = new RunMemorySampler({
    read: () => {
      state.reads++;
      return state.current;
    },
    clock: {
      setInterval: (fn: () => void) => {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      },
      clearInterval: (id: unknown) => {
        timers.delete(id as number);
      },
    },
    info: (msg: string) => lines.push(msg),
  });
  const tick = () => [...timers.values()].forEach((fn) => fn());
  return { state, timers, lines, sampler, tick };
}

/** The run.updated events in a log, oldest first, as run id and status. */
function runUpdates(log: InstanceType<typeof EventLog>): { id: string; status: string }[] {
  return log.readSince(0).flatMap((e) => (e.type === "run.updated" ? [{ id: e.data.id, status: e.data.status }] : []));
}

test("run ids are six easy-to-type characters with a digit and a letter", () => {
  for (let i = 0; i < 200; i++) {
    const id = newRunId(() => false);
    assert.match(id, /^[2-9a-hjkmnp-z]{6}$/);
    assert.match(id, /[2-9]/);
    assert.match(id, /[a-z]/);
  }
  const taken = new Set(["k7m2qa"]);
  let calls = 0;
  const id = newRunId((candidate) => (calls++ === 0 ? true : taken.has(candidate)));
  assert.ok(calls >= 2 && !taken.has(id), "an id that exists is drawn again");
});

test("runIdCandidates finds ids in Chinese and English text and skips plain words", () => {
  assert.deepEqual(runIdCandidates("看看 k7m2qa 这个的结果"), ["k7m2qa"]);
  assert.deepEqual(runIdCandidates("把k7m2qa改成英文，还有 P3X9ZA"), ["k7m2qa", "p3x9za"]);
  assert.deepEqual(runIdCandidates("the report about pandas"), [], "a word without a digit");
  assert.deepEqual(runIdCandidates("version 222222 of it"), [], "digits only");
  assert.deepEqual(runIdCandidates("k7m2qa7 and xk7m2qa"), [], "longer tokens");
  assert.deepEqual(runIdCandidates("k7m2qa k7m2qa"), ["k7m2qa"]);
  assert.deepEqual(runIdCandidates("l0o1ia"), [], "letters not in the alphabet");
});

test("a recorded run keeps its steps and files in its run file, then lands in runs.jsonl", () => {
  const run = new RunRecorder({ kind: "task", title: "调研", model: "claude-sonnet-5-5" });
  assert.equal(readRunFile(run.id)?.status, "running");
  run.step("WebSearch", "vps pricing");
  run.step("mcp__alfred__render_pdf", "reports/a.md", "writer");
  run.wrote("reports/a.md", "Write");
  run.wrote("reports/a.md", "Edit");
  run.wrote("notes/tmp.md", "Write");
  run.moved("notes/tmp.md", "notes/final.md");
  run.update({ costUsd: 0.25, modelCostUsd: { "claude-sonnet-5-5": 0.25 } });
  run.finish("done");

  const file = readRunFile(run.id);
  assert.equal(file?.status, "done");
  assert.ok(file?.endedAt);
  assert.equal(file?.toolCalls, 2);
  assert.deepEqual(file?.steps.map((s) => [s.tool, s.agent]), [["WebSearch", undefined], ["render_pdf", "writer"]]);
  assert.deepEqual(file?.files, [
    { path: "reports/a.md", tool: "Edit" },
    { path: "notes/final.md", tool: "move_file" },
  ]);
  assert.equal(file?.undelivered, undefined, "nothing records failed sends any more");

  const logged = readRunLog().find((r) => r.id === run.id);
  assert.equal(logged?.costUsd, 0.25);
  assert.ok(logged && !("steps" in logged), "the log line leaves out the steps");

  fs.rmSync(path.join(RUN_FILES_DIR, `${run.id}.json`));
  assert.equal(findRun(run.id)?.title, "调研", "a pruned run is still found in runs.jsonl");
  run.finish("failed");
  assert.equal(readRunLog().filter((r) => r.id === run.id).length, 1, "finish runs once");
});

test("a run of a task carries the task id on its file, its event and its line in runs.jsonl", () => {
  const events = new EventLog(path.join(tmp, "task-run-events", "events.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "晨报", taskId: "p3x9za", events });
  run.finish("done");

  assert.equal(readRunFile(run.id)?.taskId, "p3x9za");
  assert.equal(readRunLog().find((r) => r.id === run.id)?.taskId, "p3x9za");
  const updates = events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : []));
  assert.deepEqual(updates.map((r) => [r.status, r.taskId]), [["running", "p3x9za"], ["done", "p3x9za"]]);
  const chat = new RunRecorder({ kind: "task", title: "聊天", events });
  chat.finish("done");
  assert.equal(chat.record.taskId, undefined, "a chat run has none");
});

test("a run of a document carries the document id on its file, its event and its line in runs.jsonl", () => {
  const events = new EventLog(path.join(tmp, "document-run-events", "events.jsonl"));
  const run = new RunRecorder({ kind: "revision", title: "改写", documentId: "k7m2qa", events });
  run.finish("done");

  assert.equal(readRunFile(run.id)?.documentId, "k7m2qa");
  assert.equal(readRunLog().find((r) => r.id === run.id)?.documentId, "k7m2qa");
  const updates = events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : []));
  assert.deepEqual(updates.map((r) => [r.status, r.documentId]), [["running", "k7m2qa"], ["done", "k7m2qa"]]);
  const task = new RunRecorder({ kind: "task", title: "晨报", events });
  task.finish("done");
  assert.equal(task.record.documentId, undefined, "a run of no document has none");
});

test("runs left running by an earlier process are marked lost at startup", () => {
  const live = new RunRecorder({ kind: "task", title: "被打断的任务" });
  const lost = markLostRuns();
  assert.deepEqual(lost.map((r) => r.id), [live.id]);
  assert.equal(readRunFile(live.id)?.status, "lost");
  assert.equal(readRunLog().findLast((r) => r.id === live.id)?.status, "lost");
  assert.deepEqual(markLostRuns(), [], "only once");
});

test("pruneRunFiles removes run files that ended more than 30 days ago", () => {
  const old = new RunRecorder({ kind: "task", title: "old" });
  old.finish("done");
  const recent = new RunRecorder({ kind: "task", title: "recent" });
  recent.finish("done");
  const running = new RunRecorder({ kind: "task", title: "running" });
  const later = Date.parse(readRunFile(old.id)?.endedAt ?? "") + 31 * 86_400_000;
  // Only `old` is old enough: back-date the others' end.
  const recentFile = readRunFile(recent.id);
  assert.ok(recentFile);
  fs.writeFileSync(path.join(RUN_FILES_DIR, `${recent.id}.json`), JSON.stringify({ ...recentFile, endedAt: new Date(later - 86_400_000).toISOString() }));
  assert.ok(pruneRunFiles(later) >= 1);
  assert.equal(readRunFile(old.id), undefined);
  assert.ok(readRunFile(recent.id));
  assert.ok(readRunFile(running.id));
  assert.ok(fs.existsSync(RUNS_LOG));
});

test("a run keeps the paths it moved files away from beside its files, and not in its record", () => {
  const events = new EventLog(path.join(tmp, "moved-from.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "整理", events });
  assert.deepEqual(run.movedFrom, []);
  run.wrote("notes/tmp.md", "Write");
  run.moved("notes/tmp.md", "notes/final.md");
  run.moved("notes/old.md", "archive/old.md");
  run.moved("notes/final.md", "notes/final2.md");
  run.moved("notes/old.md", "archive/old-2.md"); // a path moved from twice is kept once
  assert.deepEqual([...run.movedFrom].sort(), ["notes/final.md", "notes/old.md", "notes/tmp.md"]);
  assert.deepEqual(run.record.files.map((f) => f.path).sort(), ["archive/old-2.md", "archive/old.md", "notes/final2.md"]);
  run.finish("done");
  assert.ok(!("movedFrom" in (readRunFile(run.id) ?? {})), "the run file does not hold it");
});

test("a run does not list what it moved into .trash/, and keeps the path it left", () => {
  const events = new EventLog(path.join(tmp, "moved-trash.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "清理", events });
  run.wrote("notes/tmp.md", "Write");
  run.moved("notes/tmp.md", ".trash/tmp.md"); // written and deleted in the same run
  run.moved("notes/old.md", ".trash/old.md");
  run.moved("reports/dir", ".trash/dir"); // a directory
  assert.deepEqual([...run.movedFrom].sort(), ["notes/old.md", "notes/tmp.md", "reports/dir"], "the removals are still committed");
  assert.deepEqual(run.record.files, [], "nothing under .trash/ is listed as written");
  assert.equal(run.wroteFiles, false);

  run.moved(".trash/old.md", "notes/old.md"); // a restore is a file the run wrote
  assert.deepEqual(run.record.files, [{ path: "notes/old.md", tool: "move_file" }]);
  assert.ok(run.movedFrom.includes(".trash/old.md"));

  run.finish("done");
  assert.deepEqual(readRunFile(run.id)?.files, [{ path: "notes/old.md", tool: "move_file" }]);
});

test("stepDetail summarizes tool inputs with workspace-relative paths", () => {
  const ws = "/workspace";
  assert.equal(stepDetail("mcp__alfred__deliver", { path: "/workspace/reports/a.md" }, ws), "reports/a.md");
  assert.equal(stepDetail("Read", { file_path: "/workspace/notes/a.md" }, ws), "notes/a.md");
  assert.equal(stepDetail("WebFetch", { url: "https://example.com/x", prompt: "..." }, ws), "https://example.com/x");
  assert.equal(stepDetail("Agent", { subagent_type: "researcher", description: "线程一" }, ws), "researcher「线程一」");
  assert.equal(stepDetail("Skill", { skill: "alfred:html-report" }, ws), "alfred:html-report");
  assert.equal(stepDetail("mcp__alfred__move_file", { from: "a.md", to: "b/a.md" }, ws), "a.md → b/a.md");
  assert.equal(stepDetail("WebSearch", { query: "x".repeat(300) }, ws).length, 160);
});

test("a queued run appends run.updated when it is queued, started and finished, and only then", () => {
  const events = new EventLog(path.join(tmp, "lifecycle.jsonl"));
  const run = new RunRecorder({ kind: "subagent", title: "核对带宽", queued: true, events });
  run.start();
  run.start();
  run.finish("done");
  run.finish("failed");
  assert.deepEqual(runUpdates(events).filter((u) => u.id === run.id).map((u) => u.status), ["queued", "running", "done"]);
});

test("steps, file writes and cost updates append no events", () => {
  const events = new EventLog(path.join(tmp, "steps.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "调研", events });
  run.step("WebSearch", "vps pricing");
  run.wrote("reports/a.md", "Write");
  run.moved("reports/a.md", "reports/b.md");
  run.update({ costUsd: 0.25 });
  assert.equal(runUpdates(events).filter((u) => u.id === run.id).length, 1, "the construction event only");
  run.finish("done");
  assert.equal(runUpdates(events).filter((u) => u.id === run.id).length, 2);
});

test("a step is also published as a live run.step event with the run id and the step as recorded, and is stored nowhere else", () => {
  const events = new EventLog(path.join(tmp, "live-steps.jsonl"));
  const heard: unknown[] = [];
  events.subscribe((event) => heard.push(event));
  const run = new RunRecorder({ kind: "task", title: "调研", events });
  const sub = new RunRecorder({ kind: "subagent", title: "读页面", parentRunId: run.id, role: "collector", events });
  run.step("mcp__alfred__render_pdf", "reports/a.md", "writer");
  sub.step("WebFetch", "https://example.com/pricing");
  run.finish("done");
  sub.finish("done");

  const live = heard.filter((event) => typeof event === "object" && event !== null && !("id" in event)) as { at: string; type: string; data: { runId: string; step: unknown } }[];
  assert.deepEqual(live.map((e) => [e.type, e.data.runId]), [["run.step", run.id], ["run.step", sub.id]]);
  assert.deepEqual(live[0]?.data.step, readRunFile(run.id)?.steps[0], "exactly the step in the run file");
  assert.deepEqual(live[1]?.data.step, readRunFile(sub.id)?.steps[0]);
  assert.deepEqual(Object.keys(live[0]?.data.step ?? {}), ["at", "tool", "detail", "agent"]);
  assert.ok(events.readSince(0).every((e) => e.type === "run.updated"), "the log holds the lifecycle only");
});

test("run.updated carries the run record without its steps", () => {
  const events = new EventLog(path.join(tmp, "shape.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "形状", model: "claude-sonnet-5-5", events });
  run.step("Read", "notes/a.md");
  const event = events.readSince(0)[0];
  assert.equal(event?.type, "run.updated");
  assert.equal(event?.data.id, run.id);
  assert.equal(event && "steps" in event.data, false);
  run.finish("done");
});

test("markLostRuns appends one lost run.updated for each run it marks", () => {
  const events = new EventLog(path.join(tmp, "lost.jsonl"));
  const live = new RunRecorder({ kind: "task", title: "仍在运行", events });
  const queued = new RunRecorder({ kind: "subagent", title: "排队中", queued: true, events });
  const lost = markLostRuns(RUN_FILES_DIR, RUNS_LOG, events);

  assert.ok(lost.some((r) => r.id === live.id) && lost.some((r) => r.id === queued.id));
  assert.deepEqual(runUpdates(events).filter((u) => u.status === "lost").map((u) => u.id), lost.map((r) => r.id));
  assert.deepEqual(markLostRuns(RUN_FILES_DIR, RUNS_LOG, events), [], "only once");
});

test("a recorder without an events option writes to the shared log in the state dir", () => {
  const run = new RunRecorder({ kind: "task", title: "默认日志" });
  run.finish("done");
  assert.ok(runUpdates(new EventLog(EVENTS_LOG)).some((u) => u.id === run.id && u.status === "done"));
});

test("a record written by an earlier version, with failed sends on it, still loads from the log and from its run file", () => {
  const old = {
    id: "w8h5ne",
    kind: "task",
    title: "旧的报告",
    status: "done",
    startedAt: "2026-10-20T01:00:00.000Z",
    endedAt: "2026-10-20T01:05:00.000Z",
    costUsd: 0.1,
    toolCalls: 2,
    files: [{ path: "reports/old.md", tool: "Write" }],
    undelivered: [{ kind: "file", path: "reports/old.pdf", at: "2026-10-20T01:05:00.000Z", error: "sendMessage failed: ret=-2" }],
  };
  fs.mkdirSync(path.dirname(RUNS_LOG), { recursive: true });
  fs.appendFileSync(RUNS_LOG, `${JSON.stringify(old)}\n`);
  fs.mkdirSync(RUN_FILES_DIR, { recursive: true });
  fs.writeFileSync(path.join(RUN_FILES_DIR, "w8h5ne.json"), JSON.stringify({ ...old, updatedAt: old.endedAt, steps: [] }));

  assert.deepEqual(readRunLog().find((r) => r.id === "w8h5ne"), old);
  assert.deepEqual(readRunFile("w8h5ne")?.undelivered, old.undelivered);
  assert.equal(findRun("w8h5ne")?.title, "旧的报告");
  assert.equal(pruneRunFiles(Date.parse("2026-10-21T00:00:00Z")), 0, "it is kept for the retention period like any other run");
});

test("the heartbeat is written at once and again on a clean stop, which marks Alfred as down", () => {
  const stop = startHeartbeat(new Date("2026-10-26T01:00:00.000Z"));
  const beat = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")) as Record<string, unknown>;
  assert.equal(beat.pid, process.pid);
  assert.equal(beat.startedAt, "2026-10-26T01:00:00.000Z");
  assert.ok(typeof beat.updatedAt === "string" && Date.now() - Date.parse(beat.updatedAt) < 5000);
  assert.equal(beat.stoppedAt, undefined);
  assert.ok(typeof (beat.memory as { rssBytes: number }).rssBytes === "number");
  assert.ok(!("lastPollAt" in beat) && !("ownerLastInboundAt" in beat), "nothing polls, and no channel keeps a push window");

  stop();
  const stopped = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8")) as Record<string, unknown>;
  assert.ok(typeof stopped.stoppedAt === "string");
  assert.equal(stopped.startedAt, beat.startedAt);
});

test("a single run logs its memory at start, its peak while live, and live=1", () => {
  const h = memoryHarness({ rssBytes: 300 * MB, cgroupBytes: 100 * MB });
  const events = new EventLog(path.join(tmp, "memory-single.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "内存", events, memory: h.sampler });
  h.state.current = { rssBytes: 300 * MB, cgroupBytes: 150 * MB };
  h.tick();
  h.state.current = { rssBytes: 300 * MB, cgroupBytes: 120 * MB };
  h.tick();
  h.state.current = { rssBytes: 300 * MB, cgroupBytes: 90 * MB };
  run.finish("done");

  assert.deepEqual(h.lines, [`run memory run=${run.id} kind=task start=100 peak=150 live=1`]);
});

test("two overlapping runs each log live=2 and the peak seen while each was live", () => {
  const h = memoryHarness({ rssBytes: 0, cgroupBytes: 100 * MB });
  const events = new EventLog(path.join(tmp, "memory-overlap.jsonl"));
  const a = new RunRecorder({ kind: "task", title: "甲", events, memory: h.sampler });
  h.state.current = { rssBytes: 0, cgroupBytes: 150 * MB };
  h.tick();
  h.state.current = { rssBytes: 0, cgroupBytes: 200 * MB };
  const b = new RunRecorder({ kind: "subagent", title: "乙", events, memory: h.sampler });
  h.state.current = { rssBytes: 0, cgroupBytes: 120 * MB };
  a.finish("done");
  h.state.current = { rssBytes: 0, cgroupBytes: 400 * MB };
  b.finish("done");

  assert.deepEqual(h.lines, [
    `run memory run=${a.id} kind=task start=100 peak=150 live=2`,
    `run memory run=${b.id} kind=subagent start=200 peak=400 live=2`,
  ]);
});

test("a queued run is not sampled until start()", () => {
  const h = memoryHarness({ rssBytes: 0, cgroupBytes: 50 * MB });
  const events = new EventLog(path.join(tmp, "memory-queued.jsonl"));
  const run = new RunRecorder({ kind: "subagent", title: "排队", queued: true, events, memory: h.sampler });
  assert.equal(h.state.reads, 0, "no read while queued");
  assert.equal(h.timers.size, 0, "no timer while queued");

  h.state.current = { rssBytes: 0, cgroupBytes: 70 * MB };
  run.start();
  assert.equal(h.state.reads, 1, "one read when the run starts running");
  assert.equal(h.timers.size, 1);
  run.finish("done");
  assert.deepEqual(h.lines, [`run memory run=${run.id} kind=subagent start=70 peak=70 live=1`]);
});

test("the sampler's timer is gone after the last live run finishes", () => {
  const h = memoryHarness({ rssBytes: 0, cgroupBytes: 10 * MB });
  const events = new EventLog(path.join(tmp, "memory-timer.jsonl"));
  const a = new RunRecorder({ kind: "task", title: "甲", events, memory: h.sampler });
  const b = new RunRecorder({ kind: "task", title: "乙", events, memory: h.sampler });
  assert.equal(h.timers.size, 1, "one timer for all live runs");
  a.finish("done");
  assert.equal(h.timers.size, 1, "still running while b is live");
  b.finish("failed", "boom");
  assert.equal(h.timers.size, 0, "stopped with the last live run");
  const readsAfter = h.state.reads;
  h.tick();
  assert.equal(h.state.reads, readsAfter, "no sample after the timer is gone");
});

test("without cgroup v2 the log uses rssBytes and says source=rss", () => {
  const h = memoryHarness({ rssBytes: 80 * MB });
  const events = new EventLog(path.join(tmp, "memory-rss.jsonl"));
  const run = new RunRecorder({ kind: "task", title: "无 cgroup", events, memory: h.sampler });
  h.state.current = { rssBytes: 90 * MB };
  h.tick();
  run.finish("done");

  assert.deepEqual(h.lines, [`run memory run=${run.id} kind=task start=80 peak=90 live=1 source=rss`]);
});

test("a run's tokens by model are on its file and its line in runs.jsonl; a record without them still loads", () => {
  const run = new RunRecorder({ kind: "task", title: "记 token" });
  const modelTokens = { "claude-sonnet-5-5": { input: 1200, output: 300, cacheRead: 40_000, cacheWrite: 2000, webSearches: 1, thinking: 80 } };
  run.update({ costUsd: 0.2, modelCostUsd: { "claude-sonnet-5-5": 0.2 }, modelTokens });
  run.finish("done");
  assert.deepEqual(readRunFile(run.id)?.modelTokens, modelTokens);

  assert.deepEqual(readRunLog().find((r) => r.id === run.id)?.modelTokens, modelTokens);

  // A run that does not know them (an older record, or a run whose first result could not tell) has no such key.
  const unknown = new RunRecorder({ kind: "task", title: "不知道" });
  unknown.update({ costUsd: 0.1, modelTokens: undefined });
  unknown.finish("done");
  assert.equal(readRunLog().find((r) => r.id === unknown.id)?.modelTokens, undefined);
  assert.equal("modelTokens" in (readRunLog().find((r) => r.id === unknown.id) ?? {}), false);
});
