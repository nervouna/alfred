type Row = Record<string, unknown>;

const events = "state/events/events.jsonl";
const tasks = "state/workbench/tasks.json";
const bots = "state/workbench/bots.json";
const runs = "state/workbench/runs.jsonl";
const external = "state/workbench/external-spend.jsonl";
const heartbeat = "state/workbench/status.json";
const accounts = "state/agent-state.json";
const mirror = "state/workbench/spend.json";
const devices = "workbench-app/devices.json";
const files = new Set([events, tasks, bots, runs, external, heartbeat, accounts, mirror, devices]);
const runFile = /^state\/workbench\/runs\/([^/]+)\.json$/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class SnapshotError extends Error {}

export function checkSnapshot(value: unknown, reason: string): asserts value {
  if (!value) throw new SnapshotError(reason);
}

function row(raw: unknown): Row {
  checkSnapshot(raw && typeof raw === "object" && !Array.isArray(raw), "record");
  return raw as Row;
}

function parse(text: string) {
  const value = row(JSON.parse(text));
  const serialized = JSON.stringify(value);
  if (serialized !== text) {
    const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : "");
    checkSnapshot(compact === serialized, "json");
  }
  return value;
}

function* lines(bytes: Buffer) {
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    checkSnapshot(end > start, "log");
    yield parse(decoder.decode(bytes.subarray(start, end)));
    start = end + 1;
  }
}

function id(value: unknown) {
  checkSnapshot(typeof value === "string" && value.trim(), "id");
  return value;
}

function unique(input: unknown) {
  checkSnapshot(Array.isArray(input), "list");
  const records = new Map<string, Row>();
  for (const item of input) {
    const record = row(item);
    const key = id(record.id);
    checkSnapshot(!records.has(key), "duplicate");
    records.set(key, record);
  }
  return records;
}

function amount(value: unknown) {
  checkSnapshot(typeof value === "number" && Number.isFinite(value) && value >= 0, "spend");
  return value;
}

function date(value: unknown) {
  checkSnapshot(typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value), "date");
  checkSnapshot(new Date(value).toISOString().slice(0, 10) === value, "date");
  return value;
}

function timestamp(value: unknown) {
  checkSnapshot(typeof value === "string" && new Date(value).toISOString() === value, "time");
}

function spend(account: Row, view: Row) {
  const day = date(account.spendDay);
  const month = day.slice(0, 7);
  const dayUsd = amount(account.spendDayUsd);
  const monthUsd = amount(account.spendMonthUsd);
  const totalUsd = amount(account.totalCostUsd);
  checkSnapshot(account.spendMonth === month && dayUsd <= monthUsd && monthUsd <= totalUsd, "spend");
  const shownDay = date(view.day);
  checkSnapshot(shownDay >= day && view.month === shownDay.slice(0, 7), "mirror");
  checkSnapshot(view.dayUsd === (shownDay === day ? dayUsd : 0), "mirror");
  checkSnapshot(view.monthUsd === (view.month === month ? monthUsd : 0), "mirror");
  return { day, dayUsd, month, monthUsd, totalUsd };
}

function appCounts(input: Row) {
  const all = unique(input.devices);
  const tokens = new Set<string>();
  let activeApps = 0;
  let revoked = 0;
  for (const device of all.values()) {
    const token = id(device.tokenSha256);
    checkSnapshot(/^[0-9a-f]{64}$/.test(token) && !tokens.has(token), "pairing");
    tokens.add(token);
    checkSnapshot(device.role === undefined || device.role === "computer" || device.role === "trigger", "role");
    if (device.revokedAt !== undefined) {
      timestamp(device.revokedAt);
      revoked++;
    } else if (!device.role) activeApps++;
  }
  checkSnapshot(activeApps > 0, "pairing");
  return { total: all.size, activeApps, revoked };
}

function runStatus(record: Row) {
  const status = id(record.status);
  if (status === "running" || status === "queued") {
    checkSnapshot(record.endedAt === undefined, "run");
  } else {
    checkSnapshot(["done", "stopped", "failed", "lost"].includes(status), "run");
    timestamp(record.endedAt);
  }
  return status;
}

function terminal(record: Row) {
  const status = runStatus(record);
  checkSnapshot(status !== "running" && status !== "queued", "active");
  return status;
}

function eventCounts(bytes: Buffer, tasksById: Map<string, Row>, botsById: Map<string, Row>, receipts: Map<string, string>) {
  const states = new Map<string, string>();
  const questions = new Set<string>();
  const jobs = new Set<string>();
  const schedules = new Map<string, unknown>();
  let lastId = 0;
  let uncertain = 0;
  let grants = 0;
  for (const event of lines(bytes)) {
    lastId++;
    checkSnapshot(event.id === lastId, "gap");
    timestamp(event.at);
    const data = row(event.data);
    const type = id(event.type);
    if (type === "bot.updated") checkSnapshot(botsById.has(id(data.id)), "bot");
    if (type === "task.updated") schedules.set(id(data.id), data.status);
    if (type === "computer.access") grants++;
    if (type === "run.updated") states.set(id(data.id), runStatus(data));
    if (type === "question.asked" || type === "question.answered") {
      const key = JSON.stringify([data.botId ?? "alfred", id(data.runId), id(data.id)]);
      if (type === "question.asked") questions.add(key);
      else if (!questions.delete(key)) uncertain++;
    }
    if (type !== "computer.exec") continue;
    if (data.tool === "job") {
      const key = JSON.stringify([data.botId, data.runId, data.computerId, id(data.jobId)]);
      if (data.started) {
        if (jobs.has(key)) uncertain++;
        jobs.add(key);
        continue;
      }
      if (!jobs.delete(key)) uncertain++;
    }
    const exit = Number.isInteger(data.exitCode) && data.signal === null;
    const signal = data.exitCode === null && typeof data.signal === "string";
    if (data.error !== null || (!exit && !signal)) uncertain++;
  }
  for (const [key, status] of schedules) {
    checkSnapshot(tasksById.has(key) && tasksById.get(key)?.status === status, "schedule");
  }
  let unresolvedRuns = 0;
  for (const [key, status] of states) {
    checkSnapshot(status !== "running" && status !== "queued", "active");
    if (status === "lost" || receipts.get(key) !== status) unresolvedRuns++;
  }
  for (const key of receipts.keys()) {
    if (!states.has(key)) unresolvedRuns++;
  }
  return { lastId, unresolvedRuns, unanswered: questions.size, uncertainEffects: jobs.size + uncertain, grants };
}

export class SnapshotFacts {
  readonly #data = new Map<string, Buffer>();
  readonly #recent = new Map<string, string>();
  #eventsSha256 = "";

  reads(name: string) {
    return files.has(name) || runFile.test(name);
  }

  add(name: string, bytes: Buffer, sha256: string) {
    const match = runFile.exec(name);
    if (match) {
      const run = parse(decoder.decode(bytes));
      const key = id(run.id);
      checkSnapshot(key === match[1], "run");
      this.#recent.set(key, terminal(run));
      return;
    }
    if (name === events) this.#eventsSha256 = sha256;
    this.#data.set(name, bytes);
  }

  #bytes(name: string) {
    const bytes = this.#data.get(name);
    checkSnapshot(bytes, "missing");
    return bytes;
  }

  #read(name: string) {
    return parse(decoder.decode(this.#bytes(name)));
  }

  summary() {
    timestamp(this.#read(heartbeat).stoppedAt);
    const tasksById = unique(this.#read(tasks).tasks);
    const botsById = this.#data.has(bots) ? unique(this.#read(bots).bots) : new Map<string, Row>();
    let paused = 0;
    for (const task of tasksById.values()) {
      checkSnapshot((task.status === "paused" || task.status === "done") && task.nextRunAt === undefined, "schedule");
      if (task.status === "paused") paused++;
    }
    const receipts = new Map<string, string>();
    for (const run of lines(this.#bytes(runs))) {
      const key = id(run.id);
      checkSnapshot(!receipts.has(key), "duplicate");
      receipts.set(key, terminal(run));
    }
    for (const [key, status] of this.#recent) checkSnapshot(receipts.get(key) === status, "receipt");
    let calls = 0;
    let reserved = 0;
    for (const call of lines(this.#data.get(external) ?? Buffer.alloc(0))) {
      calls++;
      const usd = amount(call.usd);
      if (call.reserveUsd !== undefined) {
        checkSnapshot(usd === amount(call.reserveUsd), "external");
        reserved++;
      }
    }
    return {
      eventsSha256: this.#eventsSha256,
      ...eventCounts(this.#bytes(events), tasksById, botsById, receipts),
      runs: receipts.size, bots: botsById.size, tasks: { paused, done: tasksById.size - paused },
      devices: appCounts(this.#read(devices)), external: { calls, reserved },
      spend: spend(row(this.#read(accounts).owner), this.#read(mirror)),
    };
  }
}
