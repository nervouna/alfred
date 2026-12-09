// Run records for the workbench. A run is one execution of the agent (a task,
// or a memory scan). Alfred writes the records under $STATE_DIR/workbench and
// the workbench only reads them:
//   runs.jsonl      one line per finished run, kept for good
//   runs/<id>.json  one file per live or recent run with its step timeline,
//                   rewritten at most every few seconds and pruned after 30 days
//   status.json     Alfred's heartbeat

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isTrashedPath } from "./documents/trash.ts";
import { type EventLog, sharedEventLog } from "./events.ts";
import { describeError, log } from "./log.ts";
import { STATE_DIR, readJson, writeJson } from "./store.ts";

export const WORKBENCH_STATE_DIR = path.join(STATE_DIR, "workbench");
export const RUNS_LOG = path.join(WORKBENCH_STATE_DIR, "runs.jsonl");
export const RUN_FILES_DIR = path.join(WORKBENCH_STATE_DIR, "runs");
export const STATUS_FILE = path.join(WORKBENCH_STATE_DIR, "status.json");
export const TASKS_FILE = path.join(WORKBENCH_STATE_DIR, "tasks.json");
export const LOG_FILE = path.join(WORKBENCH_STATE_DIR, "alfred.log");

/** Run files are kept this long after the run ends; runs.jsonl keeps the record for good. */
export const RUN_FILE_DAYS = 30;
const WRITE_INTERVAL_MS = 2_000;
const MAX_STEPS = 400;
const DAY_MS = 86_400_000;

/**
 * A subagent run is a background subagent a task started; it has a card of its own. An ask run is a run of the asked bot that
 * another bot's run started by asking it: its `parentRunId` is the caller's run and its `askedBy` the caller's bot.
 */
export type RunKind = "task" | "scan" | "subagent" | "revision" | "ideas" | "ask";
/** `queued`: a subagent waiting for a background slot. `lost`: the process ended while the run was live, e.g. a restart. */
export type RunStatus = "queued" | "running" | "done" | "stopped" | "failed" | "lost";

export interface RunFileChange {
  /** Workspace-relative path. */
  path: string;
  /** The tool that last wrote it, e.g. Write, Edit, move_file. */
  tool: string;
}

/** A send that failed, as an earlier version recorded it on the run. */
export interface Undelivered {
  /** A text reply, or a file the deliver tool sent. */
  kind: "reply" | "file";
  path?: string;
  at: string;
  error: string;
}

/** One line of runs.jsonl, and the head of a run file. */
export interface RunRecord {
  id: string;
  kind: RunKind;
  /** The bot whose chat this run belongs to; Alfred's runs have none. */
  botId?: string;
  /** The task this run is a run of; chat runs have none. */
  taskId?: string;
  /** The document a revision run revises. */
  documentId?: string;
  title: string;
  status: RunStatus;
  model?: string;
  sessionId?: string;
  /** For a subagent run: the run that started it, its role, and its SDK task id while it runs. For an ask run: the caller's run. */
  parentRunId?: string;
  /** For an ask run: the bot whose run asked this one (`alfred` for Alfred). */
  askedBy?: string;
  role?: string;
  agentId?: string;
  /** True when costUsd is estimated from tokens rather than reported. */
  costEstimated?: boolean;
  startedAt: string;
  endedAt?: string;
  costUsd: number;
  modelCostUsd?: Record<string, number>;
  /** The tokens the run used, by model id; absent on a record that does not know them (older ones, and a run whose first result could not tell them). */
  modelTokens?: Record<string, ModelTokens>;
  /**
   * Set only on a chat run in auto mode's shadow (src/agent/auto-mode.ts): the part of `modelCostUsd` (and of `modelTokens`, when
   * known) that the local fallback classifier is taken to have used, booked under the role `classifier` and out of the main
   * thread's. It stays inside `costUsd`, which the caps count.
   */
  classifier?: { modelCostUsd: Record<string, number>; modelTokens?: Record<string, ModelTokens> };
  toolCalls: number;
  files: RunFileChange[];
  /** Set only on a run that ended quietly: its one-line note for the owner. */
  quietNote?: string;
  /** Failed sends recorded by an earlier version. Nothing writes it any more, but old records still carry it and still load. */
  undelivered?: Undelivered[];
  error?: string;
}

/** A run of Alfred's chat: kind task, no taskId, no botId, any end status. The friction and replies counts both use it. */
export function isChatRun(run: Pick<RunRecord, "kind" | "taskId" | "botId">): boolean {
  return run.kind === "task" && run.taskId === undefined && run.botId === undefined;
}

/**
 * What a run used of one model, whole non-negative numbers. `input` is the uncached input, `cacheWrite` every cache write
 * whatever its lifetime. `thinking` is already inside `output` and is present only when the SDK reported it.
 */
export interface ModelTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  webSearches: number;
  thinking?: number;
}

export interface RunStep {
  at: string;
  tool: string;
  detail: string;
  /** Set for a step a subagent took: its role. */
  agent?: string;
}

export interface RunFile extends RunRecord {
  updatedAt: string;
  steps: RunStep[];
}

/** Alfred's heartbeat, rewritten while it runs. Only these fields reach the workbench. */
export interface Heartbeat {
  pid: number;
  startedAt: string;
  updatedAt: string;
  memory: { rssBytes: number; cgroupBytes?: number; cgroupMaxBytes?: number };
  /** Set on a clean shutdown, so the workbench shows Alfred as down at once. */
  stoppedAt?: string;
}

// Ids are short and easy to type on a phone: no 0/o, 1/l/i, at least one digit
// and one letter, so a word in a message is never taken for one.
const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const ID_LENGTH = 6;
const ID_PATTERN = /(?<![0-9a-z])[2-9a-hjkmnp-z]{6}(?![0-9a-z])/g;

function isIdShape(s: string): boolean {
  return /[2-9]/.test(s) && /[a-z]/.test(s);
}

export function newRunId(exists: (id: string) => boolean = (id) => fs.existsSync(runFilePath(id))): string {
  for (;;) {
    const bytes = crypto.randomBytes(ID_LENGTH);
    const id = Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("");
    if (isIdShape(id) && !exists(id)) return id;
  }
}

/** Candidate run ids in a message, lowercased and deduplicated, in order of appearance. */
export function runIdCandidates(text: string): string[] {
  const found = text.toLowerCase().match(ID_PATTERN) ?? [];
  return [...new Set(found.filter(isIdShape))];
}

export function runFilePath(id: string): string {
  return path.join(RUN_FILES_DIR, `${id}.json`);
}

export function readRunFile(id: string): RunFile | undefined {
  if (!/^[2-9a-hjkmnp-z]{6}$/.test(id)) return undefined;
  try {
    return readJson<RunFile>(runFilePath(id));
  } catch (err) {
    log.warn(`unreadable run file ${id}: ${describeError(err)}`);
    return undefined;
  }
}

/** Every record in runs.jsonl, oldest first. Unparsable lines are skipped. */
export function readRunLog(file = RUNS_LOG): RunRecord[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const records: RunRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as RunRecord);
    } catch {
      // A line cut short by a crash; the rest of the log is still good.
    }
  }
  return records;
}

/** The record of a run: its run file while it exists, else its line in runs.jsonl. */
export function findRun(id: string): RunRecord | undefined {
  return readRunFile(id) ?? readRunLog().findLast((r) => r.id === id);
}

/** One-line summary of a tool call's input for the step timeline. */
export function stepDetail(tool: string, input: Record<string, unknown>, workspace: string): string {
  const rel = (p: unknown) => (typeof p === "string" ? (path.isAbsolute(p) ? path.relative(workspace, p) || "." : p) : "");
  let detail: string;
  switch (tool) {
    case "WebSearch":
      detail = String(input.query ?? "");
      break;
    case "WebFetch":
      detail = String(input.url ?? "");
      break;
    case "Read":
    case "Write":
    case "Edit":
      detail = rel(input.file_path);
      break;
    case "Glob":
    case "Grep":
      detail = [input.pattern, input.path ?? input.glob].filter((v) => typeof v === "string" && v).join(" in ");
      break;
    case "ToolSearch":
      detail = String(input.query ?? "");
      break;
    case "Skill":
      detail = String(input.skill ?? "");
      break;
    case "Agent":
      detail = `${String(input.subagent_type ?? "?")}「${String(input.description ?? "")}」`;
      break;
    case "mcp__alfred__deliver":
      detail = rel(input.path);
      break;
    case "mcp__alfred__move_file":
      detail = `${rel(input.from)} → ${rel(input.to)}`;
      break;
    case "mcp__alfred__render_pdf":
      detail = rel(input.source);
      break;
    case "mcp__alfred__generate_image":
      detail = String(input.prompt ?? "");
      break;
    default:
      detail = "";
  }
  return detail.length > 160 ? `${detail.slice(0, 159)}…` : detail;
}

/** Display name of a tool in steps and file lists. */
export function toolName(tool: string): string {
  return tool.replace(/^mcp__alfred__/, "");
}

/** How often the sampler reads memory while a run is live. */
export const MEMORY_SAMPLE_MS = 5_000;
const MIB = 1024 * 1024;

export interface MemoryClock {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(timer: unknown): void;
}

export interface RunMemorySamplerOptions {
  read?: () => Heartbeat["memory"];
  /** The default clock's timer is unref'd, so an idle sampler never keeps Alfred alive. */
  clock?: MemoryClock;
  info?: (msg: string) => void;
}

interface LiveMemory {
  kind: RunKind;
  /** `cgroup` when the container's memory is readable at start, otherwise `rss`; fixed for the whole run. */
  source: "cgroup" | "rss";
  start: number;
  peak: number;
  /** The most runs live at once while this one was live, itself included. */
  maxLive: number;
}

/**
 * Samples memory while at least one run is running (queued runs are not sampled). A run's peak is the highest of
 * its start, the 5 s samples and its end; when it finishes it logs one line and the timer stops with the last run.
 */
export class RunMemorySampler {
  private readonly live = new Map<string, LiveMemory>();
  private timer: unknown;
  private readonly read: () => Heartbeat["memory"];
  private readonly clock: MemoryClock;
  private readonly info: (msg: string) => void;

  constructor(options: RunMemorySamplerOptions = {}) {
    this.read = options.read ?? memoryUsage;
    this.clock = options.clock ?? {
      setInterval: (fn, ms) => {
        const timer = setInterval(fn, ms);
        timer.unref();
        return timer;
      },
      clearInterval: (timer) => clearInterval(timer as NodeJS.Timeout),
    };
    this.info = options.info ?? ((msg) => log.info(msg));
  }

  /** A run starts running: its memory now is the start, and sampling runs from here. */
  began(id: string, kind: RunKind): void {
    const reading = this.read();
    const source = reading.cgroupBytes === undefined ? "rss" : "cgroup";
    const bytes = bytesOf(reading, source);
    this.live.set(id, { kind, source, start: bytes, peak: bytes, maxLive: 0 });
    const count = this.live.size;
    for (const entry of this.live.values()) entry.maxLive = Math.max(entry.maxLive, count);
    if (this.timer === undefined) this.timer = this.clock.setInterval(() => this.sample(), MEMORY_SAMPLE_MS);
  }

  /** A run finishes: one last sample, its log line, and the timer stops when no run is live. */
  ended(id: string): void {
    if (!this.live.has(id)) return;
    this.sample();
    const entry = this.live.get(id);
    this.live.delete(id);
    if (entry) {
      const mib = (bytes: number) => Math.round(bytes / MIB);
      const source = entry.source === "rss" ? " source=rss" : "";
      this.info(`run memory run=${id} kind=${entry.kind} start=${mib(entry.start)} peak=${mib(entry.peak)} live=${entry.maxLive}${source}`);
    }
    if (this.live.size === 0 && this.timer !== undefined) {
      this.clock.clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private sample(): void {
    if (this.live.size === 0) return;
    const reading = this.read();
    for (const entry of this.live.values()) entry.peak = Math.max(entry.peak, bytesOf(reading, entry.source));
  }
}

function bytesOf(reading: Heartbeat["memory"], source: "cgroup" | "rss"): number {
  return source === "cgroup" ? (reading.cgroupBytes ?? reading.rssBytes) : reading.rssBytes;
}

const finishListeners: ((runId: string) => void)[] = [];

/** Calls `listener` with the id of every run at its end, whatever kind it is: `finish` is the one place all of them pass through. */
export function onRunFinish(listener: (runId: string) => void): void {
  finishListeners.push(listener);
}

/** The sampler every run uses unless a test passes its own. */
const sharedMemory = new RunMemorySampler();

/**
 * Records one run: its run file while it is live, then its line in runs.jsonl.
 * Writes are throttled and never throw, so a full disk cannot break a task.
 */
export class RunRecorder {
  readonly id: string;
  private readonly file: RunFile;
  private readonly events: EventLog;
  private readonly memory: RunMemorySampler;
  private timer?: NodeJS.Timeout;
  private lastWrite = 0;
  private finished = false;
  /** The note of end_quietly, kept until the run ends: it reaches the record only if the run ends done. Not part of the run's record. */
  private quiet?: string;
  /** Files the run has delivered, and deliveries under way: while either is not zero, end_quietly is refused. Not part of the run's record. */
  private delivered = 0;
  private delivering = 0;
  /** Paths the run moved files away from. They leave `files`, but the run's commit must still record the removal. Not part of the run's record. */
  private readonly movedAway = new Set<string>();

  constructor(init: {
    kind: RunKind;
    title: string;
    model?: string;
    /** The bot whose chat this run belongs to; left out for Alfred's. */
    botId?: string;
    /** The task this run is a run of. */
    taskId?: string;
    /** The document this run revises. */
    documentId?: string;
    id?: string;
    startedAt?: string;
    queued?: boolean;
    parentRunId?: string;
    /** For an ask run: the bot whose run asked this one. */
    askedBy?: string;
    role?: string;
    /** Where the run.updated events go; the shared event log by default. */
    events?: EventLog;
    /** Where the memory samples go; the shared sampler by default. */
    memory?: RunMemorySampler;
  }) {
    this.id = init.id ?? newRunId();
    this.events = init.events ?? sharedEventLog();
    this.memory = init.memory ?? sharedMemory;
    const now = new Date().toISOString();
    this.file = {
      id: this.id,
      kind: init.kind,
      ...(init.botId ? { botId: init.botId } : {}),
      ...(init.taskId ? { taskId: init.taskId } : {}),
      ...(init.documentId ? { documentId: init.documentId } : {}),
      title: init.title,
      status: init.queued ? "queued" : "running",
      model: init.model,
      ...(init.parentRunId ? { parentRunId: init.parentRunId } : {}),
      ...(init.askedBy ? { askedBy: init.askedBy } : {}),
      ...(init.role ? { role: init.role } : {}),
      startedAt: init.startedAt ?? now,
      updatedAt: now,
      costUsd: 0,
      toolCalls: 0,
      files: [],
      steps: [],
    };
    this.write();
    this.publish();
    if (!init.queued) this.memory.began(this.id, init.kind);
  }

  get record(): Readonly<RunFile> {
    return this.file;
  }

  get wroteFiles(): boolean {
    return this.file.files.length > 0;
  }

  /** How many files the run has delivered (sent to the owner) so far. */
  get deliveredFiles(): number {
    return this.delivered;
  }

  /** The paths (workspace-relative) the run moved files away from, kept beside `files`: both are what its end commits. */
  get movedFrom(): readonly string[] {
    return [...this.movedAway];
  }

  /** The note the run ended quietly with so far (end_quietly), or undefined when it has not chosen to. */
  get quietNote(): string | undefined {
    return this.quiet;
  }

  /**
   * deliver is about to send a file: undefined when it may, else why not (the run chose to end quietly). Pair it with
   * `deliveryEnded`. Quiet and delivery exclude each other, whichever comes first.
   */
  beginDelivery(): string | undefined {
    // An asked run says nothing to the owner: its answer goes back to the bot that asked, so nothing is committed or registered here either.
    if (this.file.kind === "ask") return "This run was asked by another assistant and says nothing to the owner, so it delivers no files. Write the file under your home and name its path in your final answer.";
    if (this.quiet !== undefined) return "This run chose to end quietly (end_quietly), so it delivers nothing. Do not deliver files; end with a short summary.";
    this.delivering++;
    return undefined;
  }

  /** The delivery `beginDelivery` allowed is over; `sent` says whether the file went out. */
  deliveryEnded(sent: boolean): void {
    this.delivering--;
    if (sent) this.delivered++;
  }

  /**
   * end_quietly: the run has nothing to tell the owner. Undefined when taken (a second call replaces the note), else
   * why not (the run already delivered). The note reaches the record only if the run ends done (`finish`).
   */
  endQuietly(note: string): string | undefined {
    if (this.delivered > 0 || this.delivering > 0) return "This run already delivered, so it cannot end quietly. End with your short summary.";
    this.quiet = note;
    return undefined;
  }

  /** A tool call of the run. Besides the timeline, it is published as a live run.step event (never stored in the log). */
  step(tool: string, detail: string, agent?: string): void {
    const step: RunStep = { at: new Date().toISOString(), tool: toolName(tool), detail, ...(agent ? { agent } : {}) };
    this.file.toolCalls++;
    this.file.steps.push(step);
    if (this.file.steps.length > MAX_STEPS) this.file.steps.splice(0, this.file.steps.length - MAX_STEPS);
    this.schedule();
    this.events.publish("run.step", { runId: this.id, step: { ...step } });
  }

  /** A file the run created or changed (workspace-relative); a later write replaces the tool. */
  wrote(relPath: string, tool: string): void {
    const name = toolName(tool);
    const existing = this.file.files.find((f) => f.path === relPath);
    if (existing) existing.tool = name;
    else this.file.files.push({ path: relPath, tool: name });
    this.schedule();
  }

  /**
   * A file moved away: the old path leaves the list, and is kept in `movedFrom`. The new path joins the list unless it
   * is under .trash/: a deleted file is not one the run wrote.
   */
  moved(fromRel: string, toRel: string): void {
    this.file.files = this.file.files.filter((f) => f.path !== fromRel);
    this.movedAway.add(fromRel);
    if (isTrashedPath(toRel)) this.schedule();
    else this.wrote(toRel, "move_file");
  }

  update(patch: Partial<Pick<RunRecord, "title" | "model" | "role" | "sessionId" | "costUsd" | "modelCostUsd" | "modelTokens" | "classifier" | "agentId" | "costEstimated">>): void {
    Object.assign(this.file, patch);
    this.schedule();
  }

  /** A queued run gets its slot: it runs from now. */
  start(): void {
    if (this.file.status !== "queued") return;
    this.file.status = "running";
    this.file.startedAt = new Date().toISOString();
    this.write();
    this.publish();
    this.memory.began(this.id, this.file.kind);
  }

  /** Final state: the run file is written at once and the record appended to runs.jsonl. */
  finish(status: Exclude<RunStatus, "running">, error?: string): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.timer);
    this.file.status = status;
    this.file.endedAt = new Date().toISOString();
    if (error) this.file.error = error;
    // Only a run that ends done is quiet: a failed, stopped or lost run is not, whatever it called.
    if (status === "done" && this.quiet !== undefined) this.file.quietNote = this.quiet;
    this.memory.ended(this.id);
    this.write();
    appendRunLog(toRecord(this.file));
    this.publish();
    for (const listener of finishListeners) {
      try {
        listener(this.id);
      } catch (err) {
        log.warn(`a run-end listener failed for ${this.id}: ${describeError(err)}`);
      }
    }
  }

  /** Lifecycle changes only: the client sees the run's record in the event log. */
  private publish(): void {
    this.events.append("run.updated", toRecord(this.file));
  }

  private schedule(): void {
    if (this.finished || this.timer) return;
    const wait = Math.max(0, this.lastWrite + WRITE_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.write();
    }, wait);
    this.timer.unref();
  }

  private write(): void {
    this.lastWrite = Date.now();
    this.file.updatedAt = new Date(this.lastWrite).toISOString();
    try {
      writeJson(runFilePath(this.id), this.file);
    } catch (err) {
      log.warn(`writing run file ${this.id} failed: ${describeError(err)}`);
    }
  }
}

function toRecord(file: RunFile): RunRecord {
  const { steps: _steps, updatedAt: _updatedAt, ...record } = file;
  return record;
}

export function appendRunLog(record: RunRecord, file = RUNS_LOG): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (err) {
    log.warn(`appending run ${record.id} to the run log failed: ${describeError(err)}`);
  }
}

/** Ids of the runs that have a run file, without reading them. */
export function runFileIds(dir = RUN_FILES_DIR): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => /^[2-9a-hjkmnp-z]{6}\.json$/.test(n))
      .map((n) => n.slice(0, -5));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Every run file, newest first. */
export function listRunFiles(dir = RUN_FILES_DIR): RunFile[] {
  const names = runFileIds(dir).map((id) => `${id}.json`);
  const files: RunFile[] = [];
  for (const name of names) {
    try {
      const f = readJson<RunFile>(path.join(dir, name));
      if (f) files.push(f);
    } catch {
      // Being rewritten or damaged; the next listing sees it again.
    }
  }
  return files.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * At startup: runs still marked running belonged to an earlier process, so they
 * are lost. Their files say so, runs.jsonl gets their record, and the event log
 * gets a run.updated for each. Returns them.
 */
export function markLostRuns(dir = RUN_FILES_DIR, logFile = RUNS_LOG, events: EventLog = sharedEventLog()): RunRecord[] {
  const lost: RunRecord[] = [];
  for (const f of listRunFiles(dir)) {
    if (f.status !== "running" && f.status !== "queued") continue;
    f.status = "lost";
    f.endedAt = f.updatedAt;
    f.error = "Alfred stopped while this run was live";
    try {
      writeJson(path.join(dir, `${f.id}.json`), f);
    } catch (err) {
      log.warn(`marking run ${f.id} lost failed: ${describeError(err)}`);
    }
    const record = toRecord(f);
    appendRunLog(record, logFile);
    events.append("run.updated", record);
    lost.push(record);
  }
  return lost;
}

/** Delete run files of runs that ended more than RUN_FILE_DAYS ago. Returns how many went. */
export function pruneRunFiles(now = Date.now(), dir = RUN_FILES_DIR): number {
  let pruned = 0;
  for (const f of listRunFiles(dir)) {
    const ended = Date.parse(f.endedAt ?? "");
    if (f.status === "running" || f.status === "queued" || Number.isNaN(ended) || now - ended < RUN_FILE_DAYS * DAY_MS) continue;
    try {
      fs.rmSync(path.join(dir, `${f.id}.json`), { force: true });
      pruned++;
    } catch (err) {
      log.warn(`pruning run file ${f.id} failed: ${describeError(err)}`);
    }
  }
  return pruned;
}

function readNumber(file: string): number | undefined {
  try {
    const value = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Memory in use: the process, and its cgroup (the container) with the cap when cgroup v2 shows them. */
export function memoryUsage(): Heartbeat["memory"] {
  return {
    rssBytes: process.memoryUsage.rss(),
    cgroupBytes: readNumber("/sys/fs/cgroup/memory.current"),
    cgroupMaxBytes: readNumber("/sys/fs/cgroup/memory.max"),
  };
}

export function writeHeartbeat(beat: Heartbeat): void {
  try {
    writeJson(STATUS_FILE, beat);
  } catch (err) {
    log.warn(`writing the heartbeat failed: ${describeError(err)}`);
  }
}

/** The workbench shows Alfred as down when the heartbeat is older than 90 s. */
const HEARTBEAT_MS = 30_000;

/**
 * Writes Alfred's heartbeat now and every 30 s. The function it returns ends the beat and writes the mark
 * of a clean stop, so the workbench shows Alfred as down at once.
 */
export function startHeartbeat(startedAt = new Date()): () => void {
  const beat: Heartbeat = { pid: process.pid, startedAt: startedAt.toISOString(), updatedAt: "", memory: memoryUsage() };
  const write = (patch: Partial<Heartbeat> = {}) => {
    Object.assign(beat, patch, { updatedAt: new Date().toISOString(), memory: memoryUsage() });
    writeHeartbeat(beat);
  };
  write();
  const timer = setInterval(() => write(), HEARTBEAT_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    write({ stoppedAt: new Date().toISOString() });
  };
}
