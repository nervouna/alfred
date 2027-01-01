import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { DEFAULT_BOT_ID, type Bot, type Command } from "../../api/schema.ts";
import { Budget, type BudgetPolicy, type OwnerSpend } from "../budget/index.ts";
import { Journal } from "../journal/index.ts";
import type { openHistory } from "./history.ts";
import { prepareReply, secret, type ReplyOptions } from "./provider.ts";
import { Transcript } from "./transcript.ts";

type Message = Extract<Command, { type: "message.send" }>;
type Chat = Pick<ReplyOptions, "model" | "instructions"> & { runCapMicros: number };

export interface CoreOptions {
  directory: string;
  snapshot: string;
  history: ReturnType<typeof openHistory>;
  apiKey: string;
  policy: BudgetPolicy;
  bots: Map<string, Bot>;
  profile(botId: string): Chat;
  authorize(id: string): boolean;
  reserved(id: string): boolean;
  idleHours?: number;
  eligible?(bot: string, at: number): ReadonlySet<string>;
  transport?: Parameters<typeof prepareReply>[1];
}

const interrupted = "上次请求中断，未自动重试。";
const unavailable = "这次没有收到可确认的回复，未自动重试。";
const uncertain = "请求费用尚未确认，已暂停后续调用。";
const exceeded = "剩余额度不足，未发送请求。";

function openDatabase(directory: string, snapshot: string, create: boolean) {
  if (!isAbsolute(directory) || fs.realpathSync(directory) !== directory ||
      (fs.statSync(directory).mode & 0o077) !== 0 || !/^[0-9a-f]{64}$/.test(snapshot)) {
    throw new Error("Expected a private home and a pinned snapshot");
  }
  const file = join(directory, "core.sqlite");
  if (create) fs.closeSync(fs.openSync(file, "wx", 0o600));
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error("Invalid home file");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
    if (create) {
      db.exec(`
        CREATE TABLE origin(id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, writer TEXT NOT NULL) STRICT;
        CREATE TABLE submissions(runId TEXT PRIMARY KEY, device TEXT NOT NULL, attempt TEXT UNIQUE NOT NULL) STRICT;
      `);
      db.prepare("INSERT INTO origin VALUES (1, ?, ?)").run(snapshot, randomUUID());
    }
    const origin = db.prepare("SELECT snapshot, writer FROM origin WHERE id = 1").get();
    if (origin?.snapshot !== snapshot || !z.uuid().safeParse(origin.writer).success) {
      throw new Error("Unexpected home identity");
    }
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function messages(options: CoreOptions, transcript: Transcript, bot: string, text: string) {
  const selected: {role: "user" | "assistant"; text: string}[] = [{ role: "user", text }];
  let available = 40_000 - Buffer.byteLength(JSON.stringify(selected));
  const current = transcript.recent(bot, options.idleHours ?? 0);
  const ids = current.start && options.eligible?.(bot, current.start);
  const entries = ids ? options.history.context(bot, 40_000, ids) : [];
  entries.push(...current.messages);
  for (let i = entries.length - 2; i >= 0 && selected.length < 63; i -= 2) {
    const question = entries[i]!;
    const answer = entries[i + 1]!;
    if (question.role !== "user" || answer.role !== "assistant") throw new Error("Invalid chat pair");
    if (secret(question.text) || secret(answer.text)) continue;
    available -= Buffer.byteLength(JSON.stringify([question, answer]));
    if (available < 0) break;
    selected.unshift(question, answer);
  }
  return selected;
}

export function openCore(options: CoreOptions, create = false) {
  const db = openDatabase(options.directory, options.snapshot, create);
  try {
    return session(db, options);
  } catch (error) {
    db.close();
    throw error;
  }
}

function session(db: DatabaseSync, options: CoreOptions) {
  const { history, bots, directory, policy, apiKey } = options;
  const journal = new Journal(db, id => history.hasRun(id) || options.reserved(id));
  let spending: () => OwnerSpend;
  const budget = new Budget(db, {
    now: () => policy.now(),
    limits: owner => policy.limits(owner),
    bindOwnerSpend(read) { spending = read; },
  });
  const transcript = new Transcript(db, journal, budget);
  for (const { run } of transcript.runs()) {
    if (run.status === "queued") transcript.commit(journal.stop("owner", run.id));
    if (run.status === "running") transcript.commit(journal.settle("owner", run.id, "failed", interrupted));
  }

  let closing = false;
  let failed = false;
  const active = new Map<string, { id: string; controller: AbortController; work: Promise<void> }>();

  function authorized(device: string) {
    return !closing && !failed && options.authorize(device);
  }

  async function reply(bot: string, id: string, device: string, attemptId: string, text: string, signal: AbortSignal) {
    transcript.commit(journal.claim("owner", id));

    function finish(error: string, answer?: string) {
      if (signal.aborted || !authorized(device)) return transcript.commit(journal.stop("owner", id));
      if (answer) transcript.commit(journal.settle("owner", id, "done", answer));
      else transcript.commit(journal.settle("owner", id, "failed", error));
    }

    const { model, instructions, runCapMicros } = options.profile(bot);
    const request = prepareReply({
      model, apiKey, instructions, requestId: attemptId, directory, signal, maxOutputTokens: 4096,
      messages: messages(options, transcript, bot, text),
    }, options.transport);
    const attempt = {
      ownerId: "owner", runId: id, attemptId, model, purpose: "chat", maxMicros: request.maxMicros, runCapMicros,
    };
    if (!budget.reserve(attempt)) {
      const pending = budget.report("owner", id).pending.some(row => row.status === "unresolved");
      return finish(pending ? uncertain : exceeded);
    }
    let dispatched = false;
    const result = await request.invoke(() => {
      if (signal.aborted || !authorized(device)) return false;
      dispatched = budget.dispatch(attempt);
      return dispatched;
    }).catch(() => ({ micros: null, text: undefined }));
    if (!dispatched) {
      budget.release(attempt);
      return finish(unavailable);
    }
    const status = budget.settle(attempt, result.micros);
    if (status === "unresolved") return finish(uncertain);
    const answer = result.text;
    if (!answer?.trim() || secret(answer) || answer.includes(apiKey)) return finish(unavailable);
    finish(unavailable, answer);
  }

  function stop(id: string) {
    for (const task of active.values()) {
      if (task.id !== id || task.controller.signal.aborted) continue;
      task.controller.abort();
      return true;
    }
    return false;
  }

  function processMessage(command: Message, device?: string) {
    if (!device || !authorized(device)) return "unsupported";
    const prior = history.lookup(command) ?? journal.lookup("owner", command)?.status;
    if (prior) return prior;
    const { botId = DEFAULT_BOT_ID, clientId, text } = command;
    const halt = text.trim() === "/stop";
    if (!apiKey || command.files || !text.isWellFormed() || text.includes("\0") || secret(text) ||
        text.includes(apiKey) || secret(clientId) || clientId.includes(apiKey) ||
        (!halt && text.trimStart().startsWith("/")) || (botId !== DEFAULT_BOT_ID && !bots.has(botId))) return "unsupported";
    const current = active.get(botId);
    if (current && !halt) return "conflict";
    const result = journal.admit("owner", command);
    if (result.status !== "accepted") return result.status;
    const id = result.receipt.runId;
    const attemptId = randomUUID();
    db.prepare("INSERT INTO submissions VALUES (?, ?, ?)").run(id, device, attemptId);
    transcript.accept(botId);
    if (halt) {
      transcript.commit(journal.claim("owner", id));
      const stopped = current && stop(current.id);
      const response = stopped ? "已请求停止。" : "当前没有正在执行的请求。";
      transcript.commit(journal.settle("owner", id, "done", response));
      return "accepted";
    }
    const controller = new AbortController();
    const work = Promise.resolve().then(() => reply(botId, id, device, attemptId, text, controller.signal)).catch(() => {
      const report = budget.report("owner", id);
      if (report.needsRecovery || report.pending.some(charge => charge.runId === id)) {
        failed = true;
        return;
      }
      const run = journal.get("owner", botId, id);
      if (run?.state === "running") transcript.commit(journal.settle("owner", id, "failed", unavailable));
      else failed = true;
    }).catch(() => { failed = true; }).finally(() => { active.delete(botId); });
    active.set(botId, { id, controller, work });
    return "accepted";
  }

  return {
    authorize: authorized,
    stop,
    events: history.events(transcript),
    admit(command: Message, device?: string) {
      try {
        return processMessage(command, device);
      } catch (error) {
        failed = true;
        throw error;
      }
    },
    runs: () => transcript.runs(),
    spend: () => spending(),
    healthy: () => !failed && !closing,
    async close() {
      if (closing) return;
      closing = true;
      for (const task of active.values()) task.controller.abort();
      await Promise.all(Array.from(active.values(), task => task.work));
      db.close();
    },
  };
}
