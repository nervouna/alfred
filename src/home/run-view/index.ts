import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { EventSchema, type Event, type Question, type Run } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { AppFeed } from "../feed/index.ts";
import type { AppProfile, appSource, Mirror, Stores } from "./app.ts";

type AppSource = ReturnType<typeof appSource>;

interface Snapshot {
  cursor: number;
  digest: string;
  text: string;
}

interface Chat {
  id: string;
  startedAt: string;
  lastAt: string;
  title: string;
  steered: boolean;
  card?: Question;
  askId?: string;
  confirmedAt?: string;
  childAt?: string;
  decision?: "confirmed" | "declined" | "cancelled";
  waiting?: boolean;
  pending?: boolean;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Inconsistent run view");
}

function* history(events: ApiEvents, end: number) {
  let cursor = 0;
  while (cursor < end) {
    const limit = Math.min(128, end - cursor);
    const page = events.readSince(cursor, limit);
    check(page.length > 0 && page.length <= limit);
    for (const item of page) {
      const event = EventSchema.parse(item);
      check(event.id === cursor + 1);
      cursor = event.id;
      yield event;
    }
  }
  check(events.readSince(end, 1).length === 0 && events.lastId() === end);
}

function question(chat: Chat, event: Extract<Event, { type: "question.asked" | "question.answered" }>, askedBotId?: string) {
  check(!event.data.botId && !chat.decision);
  const write = event.data.id === "write-" + chat.id;
  if (!write) check(askedBotId && !chat.waiting && !chat.pending);
  if (event.type === "question.asked") {
    check(!chat.card && event.data.questions.length === 1);
    const card = event.data.questions[0]!;
    if (!write) {
      check(card.header === "问助手" && card.options[0]?.label === "确认" && card.options[1]?.label === "不要");
      chat.askId = event.data.id;
    }
    check(!card.multiSelect && card.options.length === 2 && card.options[0]!.label !== card.options[1]!.label);
    chat.card = card;
    return;
  }
  const card = chat.card;
  check(card && (chat.askId ?? "write-" + chat.id) === event.data.id);
  const { answers, cancelled } = event.data;
  if (cancelled) {
    if (chat.askId) check(!Object.keys(answers).length);
    chat.decision = "cancelled";
  } else {
    check(Object.keys(answers).length === 1 && Object.hasOwn(answers, card.question));
    const selected = answers[card.question];
    check(selected === card.options[0]!.label || selected === card.options[1]!.label);
    chat.decision = selected === card.options[0]!.label ? "confirmed" : "declined";
    if (chat.askId && chat.decision === "confirmed") chat.confirmedAt = event.at;
  }
  chat.card = undefined;
}

function pairedHeader(chat: Chat, run: Run, claimed: boolean, replied: boolean) {
  check(!chat.card);
  if (run.status === "running") {
    check(run.model === undefined && run.error === undefined);
    if (!claimed) {
      check(run.title === chat.title);
    } else if (!run.botId && run.title.startsWith("Waiting for computer ")) {
      check(!chat.askId && chat.decision === "confirmed" && !chat.waiting && !chat.pending);
      chat.waiting = true;
    } else {
      check(!chat.pending && /^Pending: \S/.test(run.title));
      if (run.botId) check(run.title === "Pending: Review required");
      chat.pending = true;
    }
    return;
  }
  check(run.title === chat.title && (run.status === "done") === replied);
  if (!claimed) check(run.costUsd === 0 && run.error === undefined);
  if (run.costUsd > 0 || replied) check(run.model?.trim());
  if (run.status === "failed") check(!run.botId && run.error?.trim());
  if (run.status === "stopped") check(run.error === undefined || run.error === "Unresolved model charge");
  if (replied) check(run.error === undefined && !(run.botId && chat.pending));
}

function snapshot(events: ApiEvents, previous?: Snapshot, app?: AppSource) {
  const cursor = events.lastId();
  check(Number.isSafeInteger(cursor) && cursor >= (previous?.cursor ?? 0));
  const hash = createHash("sha256");
  const records = new Map<string, Run>();
  const clients = new Set<string>();
  const combined = app?.history();
  const paired = app?.paired;
  const admitted = new Set<string>();
  const chats = new Map<string | undefined, Chat>();
  let reply: { id: string; at: string } | undefined;
  for (const event of history(events, cursor)) {
    hash.update(JSON.stringify(event));
    if (event.id === previous?.cursor) check(hash.copy().digest("hex") === previous.digest);
    if (reply) {
      check(event.type === "run.updated" && event.data.status === "done" && event.data.id === reply.id && event.at === reply.at);
    }
    const parent = chats.get(undefined);
    if (parent?.childAt) {
      check(event.at === parent.childAt);
      const message = event.type === "message.created" && event.data.direction === "out" && event.data.runId === parent.id;
      check(message || (event.type === "run.updated" && event.data.id === parent.id && event.data.status !== "running"));
    }
    if (app?.askedBotId && event.type === "run.updated" && event.data.kind === "ask") {
      const run = event.data;
      check(parent?.askId && parent.confirmedAt && parent.id === run.parentRunId && !parent.childAt);
      check(!admitted.has(run.id) && !records.has(run.id) && run.askedBy === "alfred" && run.botId === app.askedBotId);
      check(run.startedAt === parent.confirmedAt && Date.parse(event.at) >= Date.parse(parent.lastAt) && run.endedAt === event.at);
      check(run.title === "ask" && run.model?.trim() && run.costUsd >= 0 && !run.files.length);
      check(!run.taskId && !run.documentId && !run.quietNote && ["done", "failed", "stopped"].includes(run.status));
      check(run.error === undefined || (run.status === "stopped" && run.error === "Unresolved model charge" && run.costUsd === 0));
      parent.childAt = event.at;
      records.set(run.id, run);
      continue;
    }
    if (combined?.accept(event, admitted, records)) continue;
    check(event.type === "run.updated" || event.type === "message.created" ||
      event.type === "question.asked" || event.type === "question.answered");
    const { botId } = event.data;
    check(!botId || botId === app?.directBotId);
    const current = chats.get(botId);
    if (paired && current) {
      check(Date.parse(event.at) >= Date.parse(current.lastAt));
      current.lastAt = event.at;
    }
    if (event.type === "message.created" && event.data.direction === "in") {
      const { runId, clientId, id, channel, files, input } = event.data;
      check(runId && clientId && !clients.has(clientId) && channel === "app" && event.data.at === event.at);
      if (paired) check(!event.data.taskId && event.data.error === undefined);
      if (botId) check(!current && !files.length && !input && event.data.text.trim());
      clients.add(clientId);
      if (!current) {
        check(id === "in-" + runId && !records.has(runId) && !admitted.has(runId));
        admitted.add(runId);
        chats.set(botId, { id: runId, startedAt: event.at, lastAt: event.at, title: event.data.text, steered: false });
      } else {
        check(runId === current.id && records.has(runId) && !current.steered);
        check(id === "steer-" + runId && !files.length && input !== "voice" && event.data.text.trim());
        if (paired) check(current.decision === "confirmed" && current.waiting && !current.pending);
        current.steered = true;
      }
      continue;
    }
    check(current);
    if (event.type !== "run.updated") {
      check(event.data.runId === current.id && records.has(current.id));
      if (!paired) continue;
      if (event.type === "message.created") {
        const message = event.data;
        check(!current.card && message.id === "out-" + current.id && message.at === event.at);
        check(message.channel === "app" && !message.clientId && !message.taskId && !message.files.length);
        check(!message.input && message.error === undefined && message.text.trim());
        reply = { id: current.id, at: event.at };
      } else {
        question(current, event, app?.askedBotId);
      }
      continue;
    }
    const run = event.data;
    check(run.id === current.id && run.startedAt === current.startedAt && run.kind === "task");
    check(!run.taskId && !run.documentId && !run.parentRunId && !run.quietNote && !run.files.length);
    check(run.costUsd >= 0);
    if (paired) pairedHeader(current, run, records.has(run.id), !!reply);
    reply = undefined;
    if (run.status === "running") {
      check(!run.endedAt && !run.error && run.costUsd === 0);
    } else {
      check(run.status === "done" || run.status === "failed" || run.status === "stopped");
      check(run.endedAt === event.at && (records.has(run.id) || run.status === "stopped"));
      if (current.askId && run.status === "done") check(current.childAt);
      chats.delete(botId);
    }
    records.set(run.id, run);
  }
  check(!reply && !chats.get(undefined)?.childAt);
  let text = "";
  for (const record of records.values()) text += JSON.stringify(record) + "\n";
  const next = { cursor, digest: hash.digest("hex"), text };
  return { next, mirrors: combined?.finish() ?? [] };
}

function same(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function privateDirectory(path: string) {
  const stat = fs.lstatSync(path);
  check(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077));
  check(fs.realpathSync.native(path) === path);
  return stat;
}

function verifyFile(path: string, text: string, expected?: fs.Stats) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && !(stat.mode & 0o077));
    if (expected) check(same(stat, expected) && stat.size === expected.size);
    const contents = Buffer.from(text);
    check(stat.size === contents.length && fs.readFileSync(fd).equals(contents));
    check(same(stat, fs.lstatSync(path)));
    return stat;
  } finally {
    fs.closeSync(fd);
  }
}

function destination(root: string) {
  check(dirname(root) === fs.realpathSync(tmpdir()));
  const state = privateDirectory(root);
  check(!fs.readdirSync(root).length);
  const directory = join(root, "workbench");
  fs.mkdirSync(directory, { mode: 0o700 });
  const workbench = privateDirectory(directory);
  const file = join(directory, "runs.jsonl");
  let published: fs.Stats | undefined;
  const siblings = new Map<string, { stat: fs.Stats; version: number }>();

  function verify(mirrors: Mirror[], previous?: Snapshot, temporary?: string) {
    check(same(state, privateDirectory(root)) && fs.readdirSync(root).length === 1);
    check(same(workbench, privateDirectory(directory)));
    const names = fs.readdirSync(directory).filter(name => name !== temporary);
    if (!published || !previous) {
      check(!names.length && !mirrors.length);
      return;
    }
    check(names.length === 1 + mirrors.length && names.includes("runs.jsonl"));
    verifyFile(file, previous.text, published);
    for (const { name, text, version } of mirrors) {
      check(names.includes(name));
      const prior = siblings.get(name);
      const expected = prior?.version === version ? prior.stat : undefined;
      const stat = verifyFile(join(directory, name), text, expected);
      siblings.set(name, { stat, version });
    }
  }

  function publish(next: Snapshot, mirrors: Mirror[], previous?: Snapshot) {
    verify(mirrors, previous);
    if (next.text === previous?.text) return;
    const name = "." + randomUUID() + ".tmp";
    const temporary = join(directory, name);
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, next.text);
      fs.fsyncSync(fd);
      const staged = fs.fstatSync(fd);
      verify(mirrors, previous, name);
      check(staged.nlink === 1 && same(staged, fs.lstatSync(temporary)));
      fs.renameSync(temporary, file);
      published = staged;
    } finally {
      try {
        const leftover = fs.lstatSync(temporary, { throwIfNoEntry: false });
        if (leftover && same(leftover, fs.fstatSync(fd))) fs.unlinkSync(temporary);
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  function remember(record: (path: string, stat: fs.Stats) => void) {
    check(published);
    record(file, published);
    for (const [name, { stat }] of siblings) record(join(directory, name), stat);
  }

  return { publish, remember };
}

export function openRunView(stateDirectory: string, events: ApiEvents) {
  return openView(stateDirectory, events).view;
}

export async function openAppRunView(stateDirectory: string, feed: AppFeed, options?: AppProfile) {
  const { appSource } = await import("./app.ts");
  const source = appSource(feed, options);
  const { view, bindStores } = openView(stateDirectory, source.events, source);
  return Object.assign(view, { bindStores });
}

function openView(stateDirectory: string, events: ApiEvents, app?: AppSource) {
  const { publish, remember } = destination(stateDirectory);
  let previous: Snapshot | undefined;
  let error: Error | undefined;
  let scheduled: NodeJS.Immediate | undefined;
  let refreshing = false;
  let closed = false;

  function bindStores(stores: Stores) {
    check(app && previous && !closed && !refreshing);
    app.bindStores(stores);
    return refresh();
  }

  function refresh(record?: (path: string, stat: fs.Stats) => void) {
    if (closed || refreshing) return false;
    clearImmediate(scheduled);
    scheduled = undefined;
    refreshing = true;
    try {
      const { next, mirrors } = snapshot(events, previous, app);
      if (closed) return false;
      publish(next, mirrors, previous);
      if (record) remember(record);
      previous = next;
      error = undefined;
      return true;
    } catch {
      error = new Error("Run view refresh failed");
      return false;
    } finally {
      refreshing = false;
    }
  }

  const detach = events.subscribe(event => {
    if ("id" in event && !closed && !scheduled) scheduled = setImmediate(refresh);
  });
  refresh();
  const view = {
    refresh,
    get error() { return error; },
    close() {
      if (closed) return;
      detach();
      if (scheduled) refresh();
      closed = true;
      clearImmediate(scheduled);
    },
  };
  return { view, bindStores };
}
