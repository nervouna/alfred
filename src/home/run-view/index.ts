import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { EventSchema, type Run } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { AppFeed } from "../feed/index.ts";
import type { appSource, Mirror, Stores } from "./app.ts";

type AppSource = ReturnType<typeof appSource>;

interface Snapshot {
  cursor: number;
  digest: string;
  text: string;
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

function snapshot(events: ApiEvents, previous?: Snapshot, app?: AppSource) {
  const cursor = events.lastId();
  check(Number.isSafeInteger(cursor) && cursor >= (previous?.cursor ?? 0));
  const hash = createHash("sha256");
  const records = new Map<string, Run>();
  const clients = new Set<string>();
  const combined = app?.history();
  let current: { id: string; startedAt: string; steered: boolean } | undefined;
  for (const event of history(events, cursor)) {
    hash.update(JSON.stringify(event));
    if (event.id === previous?.cursor) check(hash.copy().digest("hex") === previous.digest);
    if (combined?.accept(event, current?.id, records)) continue;
    if (event.type === "message.created" && event.data.direction === "in") {
      const { runId, clientId, id, channel, files, input } = event.data;
      check(runId && clientId && !clients.has(clientId) && channel === "app" && event.data.at === event.at);
      clients.add(clientId);
      if (!current) {
        check(id === "in-" + runId && !records.has(runId));
        current = { id: runId, startedAt: event.at, steered: false };
      } else {
        check(runId === current.id && records.has(runId) && !current.steered);
        check(id === "steer-" + runId && !files.length && input !== "voice" && event.data.text.trim());
        current.steered = true;
      }
      continue;
    }
    check(current);
    if (event.type !== "run.updated") {
      check(event.type === "message.created" || event.type === "question.asked" || event.type === "question.answered");
      check(event.data.runId === current.id && records.has(current.id));
      continue;
    }
    const run = event.data;
    check(run.id === current.id && run.startedAt === current.startedAt && run.kind === "task");
    check(!run.botId && !run.taskId && !run.documentId && !run.parentRunId && !run.quietNote && !run.files.length);
    check(run.costUsd >= 0);
    if (run.status === "running") {
      check(!run.endedAt && !run.error && run.costUsd === 0);
    } else {
      check(run.status === "done" || run.status === "failed" || run.status === "stopped");
      check(run.endedAt === event.at && (records.has(run.id) || run.status === "stopped"));
      current = undefined;
    }
    records.set(run.id, run);
  }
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

export async function openAppRunView(stateDirectory: string, feed: AppFeed) {
  const { appSource } = await import("./app.ts");
  const source = appSource(feed);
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
