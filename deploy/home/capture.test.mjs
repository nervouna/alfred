import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "capture.sh");
const at = "2026-12-26T04:28:00.000Z";

test("an independent encrypted restore includes paused state, hidden files, empty folders and the writer", t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "home-restore-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const source = join(scratch, "source");
  const target = join(scratch, "restored");
  const key = join(scratch, "key");
  fs.writeFileSync(key, randomBytes(32).toString("hex"), { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, HOME: scratch, RESTIC_REPOSITORY: join(scratch, "repository"), RESTIC_PASSWORD_FILE: key,
  };
  function restic(...args) {
    return execFileSync("restic", args, { env, encoding: "utf8" });
  }
  function capture(...args) {
    return spawnSync("/bin/bash", [script, source, ...args], { env, encoding: "utf8" });
  }
  function write(name, value) {
    const file = join(source, name);
    fs.mkdirSync(join(file, ".."), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  }
  const day = at.slice(0, 10);
  const month = day.slice(0, 7);
  const owner = { spendDay: day, spendMonth: month, spendDayUsd: 0, spendMonthUsd: 0, totalCostUsd: 0 };
  const task = { id: "q3rq3r", status: "paused" };
  write("state/agent-state.json", { owner });
  write("state/workbench/spend.json", { day, month, dayUsd: 0, monthUsd: 0 });
  write("state/workbench/status.json", { stoppedAt: at });
  write("state/workbench/tasks.json", { tasks: [task] });
  write("state/workbench/bots.json", { bots: [] });
  write("state/workbench/runs.jsonl", "");
  write("state/events/events.jsonl", JSON.stringify({ id: 1, at, type: "task.updated", data: task }) + "\n");
  write("workbench-app/devices.json", { devices: [{ id: "dh3jq7", tokenSha256: "0".repeat(64) }] });
  write("workspace/.hidden.tmp", "private contents");
  fs.mkdirSync(join(source, "workspace", "empty"));
  fs.mkdirSync(join(source, "state", "workspace-plugin"));
  fs.symlinkSync("/workspace/skills", join(source, "state", "workspace-plugin", "skills"));
  restic("init");
  const first = capture(target);
  assert.equal(first.status, 0, first.stderr);
  const saved = JSON.parse(first.stdout);
  assert.equal(saved.verified.tasks.paused, 1);
  assert.match(saved.snapshot, /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(join(target, "workspace/.hidden.tmp"), "utf8"), "private contents");
  assert.ok(fs.statSync(join(target, "workspace/empty")).isDirectory());
  assert.equal(fs.readlinkSync(join(target, "state/workspace-plugin/skills")), "/workspace/skills");
  assert.doesNotMatch(first.stdout + first.stderr, /private contents|\.hidden|dh3jq7|q3rq3r/);
  assert.notEqual(capture(target).status, 0);
  write("home/core.sqlite", "closed bytes");
  assert.notEqual(capture(join(scratch, "no-writer")).status, 0);
  const second = capture(join(scratch, "later"), "--home");
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).verified.home, true);
  const ids = JSON.parse(restic("snapshots", "--json")).map(row => row.id);
  assert.deepEqual(ids.sort(), [saved.snapshot, JSON.parse(second.stdout).snapshot].sort());
  assert.notEqual(capture(join(source, "disallowed"), "--home").status, 0);
  write("state/workbench/tasks.json", { tasks: [{ ...task, status: "active" }] });
  assert.notEqual(capture(join(scratch, "active"), "--home").status, 0);
  assert.equal(JSON.parse(restic("snapshots", "--json")).length, 2);
});
