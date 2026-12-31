import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { SnapshotFacts } from "./snapshot-facts.ts";
import { compareSnapshots, inspectSnapshot } from "./snapshot.ts";

const at = "2026-12-26T04:28:00.000Z";
const run = { id: "ut23yz", status: "done", endedAt: at };
const task = { id: "g4p9r2", status: "paused" };
const day = "2026-12-26";
const month = "2026-12";
const owner = { spendDay: day, spendDayUsd: 0.15, spendMonth: month, spendMonthUsd: 8.25, totalCostUsd: 19 };
const tokenSha256 = "f".repeat(64);
const device = { id: "private-device", name: "private-label", tokenSha256 };
const job = { tool: "job", botId: "alfred", computerId: "host", jobId: "p3", started: true };
const log = [
  { id: 1, type: "task.updated", at, data: task },
  { id: 2, type: "run.updated", at, data: { id: run.id, status: "running" } },
  { id: 3, type: "question.asked", at, data: { id: "k8", runId: run.id } },
  { id: 4, type: "computer.exec", at, data: job },
  { id: 5, type: "run.updated", at, data: run },
  { id: 6, type: "run.updated", at, data: { ...run, id: "2yud8u", status: "lost" } },
];

function lines(items: unknown[]) {
  return items.map(item => JSON.stringify(item) + "\n").join("");
}

function fixture(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "snapshot-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = join(base, "source");
  const copy = join(base, "restore");
  function put(name: string, data: unknown) {
    const file = join(root, name);
    fs.mkdirSync(join(file, ".."), { recursive: true });
    const bytes = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2);
    fs.writeFileSync(file, bytes, { mode: 0o600 });
  }
  put("state/events/events.jsonl", lines(log));
  put("state/agent-state.json", { owner });
  put("state/workbench/bots.json", { bots: [{ id: "private-bot" }] });
  put("state/workbench/tasks.json", { timeZone: "Asia/Taipei", tasks: [task, { id: "7zpp6k", status: "done" }] });
  put("state/workbench/runs.jsonl", lines([run]));
  put("state/workbench/runs/ut23yz.json", run);
  put("state/workbench/status.json", { stoppedAt: at });
  put("state/workbench/spend.json", { day, month, dayUsd: 0.15, monthUsd: 8.25 });
  put("state/workbench/external-spend.jsonl", lines([{ usd: 0.05 }, { usd: 0.5, reserveUsd: 0.5 }]));
  put("state/workspace-plugin/.claude-plugin/plugin.json", {});
  fs.symlinkSync("/workspace/skills", join(root, "state/workspace-plugin/skills"));
  put("workbench-app/devices.json", { devices: [device] });
  put("workspace/skills/private-name/日记", "private-text");
  put("workspace/binary", Buffer.alloc(150_000, 255));
  fs.mkdirSync(join(root, "workspace/empty"));
  function restore() {
    fs.cpSync(root, copy, { recursive: true, verbatimSymlinks: true });
  }
  return { base, root, put, copy, restore };
}

test("a restored copy agrees on bytes, held tasks, old counters and outstanding evidence without replay", t => {
  const { root, copy, restore } = fixture(t);
  restore();
  const receipt = compareSnapshots(root, copy);
  assert.deepEqual(inspectSnapshot(copy), receipt);
  assert.equal(receipt.lastId, log.length);
  assert.equal(receipt.eventsSha256, createHash("sha256").update(lines(log)).digest("hex"));
  assert.deepEqual(receipt.tasks, { paused: 1, done: 1 });
  assert.equal(receipt.runs, 1);
  assert.equal(receipt.bots, 1);
  assert.equal(receipt.unresolvedRuns, 1);
  assert.equal(receipt.uncertainEffects, 1);
  assert.equal(receipt.unanswered, 1);
  assert.equal(receipt.links, 1);
  assert.deepEqual(receipt.devices, { total: 1, activeApps: 1, revoked: 0 });
  assert.deepEqual(receipt.spend, { day, dayUsd: 0.15, month, monthUsd: 8.25, totalUsd: 19 });
  assert.deepEqual(receipt.external, { calls: 2, reserved: 1 });
  assert.throws(() => compareSnapshots(root, root), /alias/);
});

test("a stopped check is standalone and never prints source names, paths, identifiers or parser diagnostics", t => {
  const { root, base, copy, restore, put } = fixture(t);
  restore();
  for (const name of ["snapshot.ts", "snapshot-facts.ts"]) {
    fs.copyFileSync(join(import.meta.dirname, name), join(base, name));
  }
  function cli(status: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [join(base, "snapshot.ts"), ...args], { cwd: base, encoding: "utf8" });
    assert.equal(result.status, status);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /private-|ut23yz|SyntaxError|daySecret/);
    assert.ok(!output.includes(root) && !output.includes(tokenSha256));
    if (status) assert.equal(result.stdout, "");
    else assert.deepEqual(JSON.parse(result.stdout), inspectSnapshot(root));
  }
  cli(0, "inspect", root);
  cli(0, "compare", root, copy);
  cli(0, "verify", copy, inspectSnapshot(root).sha256);
  cli(1, "verify", copy, "e".repeat(64));
  cli(1, "compare", root, join(root, "private-name"));
  cli(1, "inspect", root, "--bad-option");
  put("state/workbench/spend.json", '{"daySecret":"private-content",}');
  cli(1, "inspect", root);
});

test("names, modes, empty directories, opaque bytes and additional files all affect the comparison", t => {
  const { root, copy, restore } = fixture(t);
  const binary = join(copy, "workspace/binary");
  const empty = join(copy, "workspace/empty");
  for (const change of [
    () => fs.writeFileSync(binary, Buffer.alloc(150_000, 254)),
    () => fs.chmodSync(binary, 0o644),
    () => fs.renameSync(binary, binary + ".new"),
    () => fs.rmdirSync(empty),
    () => fs.writeFileSync(join(empty, "extra"), ""),
  ]) {
    restore();
    change();
    assert.throws(() => compareSnapshots(root, copy), /mismatch/);
    fs.rmSync(copy, { recursive: true });
  }
});

test("including Home state is explicit on both sides and covers database and journal bytes", t => {
  const { root, copy, restore, put } = fixture(t);
  const original = inspectSnapshot(root);
  assert.throws(() => inspectSnapshot(root, true));
  put("home/core.sqlite", "original");
  put("home/core.sqlite-wal", "journal");
  assert.throws(() => inspectSnapshot(root), /scope/);
  restore();
  const receipt = compareSnapshots(root, copy, true);
  assert.notEqual(original.sha256, receipt.sha256);
  put("home/core.sqlite-wal", "changed");
  assert.throws(() => compareSnapshots(root, copy, true), /mismatch/);
});

test("a scan detects late replacement of an already-read object even with identical bytes", t => {
  const { root, base } = fixture(t);
  const original = SnapshotFacts.prototype.summary;
  t.mock.method(SnapshotFacts.prototype, "summary", function (this: SnapshotFacts) {
    const file = join(root, "state/agent-state.json");
    const temp = join(base, "replacement");
    fs.copyFileSync(file, temp);
    fs.renameSync(temp, file);
    return original.call(this);
  });
  assert.throws(() => inspectSnapshot(root), /changed/);
});

test("a symlink, hard link, socket or link replacing a root cannot extend the selection", async t => {
  const { root, base } = fixture(t);
  const target = join(root, "workspace/leak");
  const file = join(root, "state/agent-state.json");
  fs.symlinkSync(file, target);
  assert.throws(() => inspectSnapshot(root), /link/);
  fs.unlinkSync(target);
  fs.linkSync(file, target);
  assert.throws(() => inspectSnapshot(root), /kind/);
  fs.unlinkSync(target);
  const server = createServer();
  server.listen(target);
  await once(server, "listening");
  try {
    assert.throws(() => inspectSnapshot(root), /kind/);
  } finally {
    server.close();
    await once(server, "close");
  }
  fs.symlinkSync(root, join(base, "redirect"));
  assert.throws(() => inspectSnapshot(join(base, "redirect")), /root/);
  const skills = join(root, "state/workspace-plugin/skills");
  fs.unlinkSync(skills);
  fs.symlinkSync("/workspace/other", skills);
  assert.throws(() => inspectSnapshot(root), /link/);
});

test("incomplete stops and active or ambiguous records cannot establish readiness", t => {
  const { root, put } = fixture(t);
  const invalid: [string, unknown][] = [
    ["workbench/status.json", { updatedAt: at }],
    ["workbench/tasks.json", { tasks: [{ ...task, status: "active" }] }],
    ["workbench/tasks.json", { tasks: [{ ...task, nextRunAt: at }] }],
    ["workbench/tasks.json", { tasks: [{ ...task, status: "done" }] }],
    ["workbench/bots.json", { bots: [{ id: "a" }, { id: "a" }] }],
    ["workbench/runs/ut23yz.json", { id: run.id, status: "queued" }],
    ["workbench/runs/ut23yz.json", { ...run, status: "stopped" }],
    ["workbench/runs.jsonl", lines([run, run])],
    ["workbench/external-spend.jsonl", lines([{ usd: 0.01, reserveUsd: 0.02 }])],
    ["events/events.jsonl", lines(log).trimEnd()],
    ["events/events.jsonl", lines(log.slice(1))],
    ["events/events.jsonl", lines(log.slice(0, 2))],
    ["agent-state.json", { owner: { ...owner, spendDayUsd: -1 } }],
    ["agent-state.json", '{"owner":{}, "owner":' + JSON.stringify(owner) + "}"],
    ["workbench/spend.json", { day, month, dayUsd: 0.16, monthUsd: 8.25 }],
  ];
  for (const [name, data] of invalid) {
    const file = "state/" + name;
    const original = fs.readFileSync(join(root, file));
    put(file, data);
    assert.throws(() => inspectSnapshot(root), name);
    put(file, original);
    inspectSnapshot(root);
  }
  put("workbench-app/devices.json", { devices: [{ ...device, revokedAt: at }] });
  assert.throws(() => inspectSnapshot(root), /pairing/);
});

test("a never-created bot catalog is empty only without contrary history", t => {
  const { root, put } = fixture(t);
  fs.unlinkSync(join(root, "state/workbench/bots.json"));
  assert.equal(inspectSnapshot(root).bots, 0);
  put("state/events/events.jsonl", lines([...log, { id: 7, at, type: "bot.updated", data: { id: "old" } }]));
  assert.throws(() => inspectSnapshot(root), /bot/);
});
