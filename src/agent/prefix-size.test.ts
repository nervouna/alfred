// scripts/prefix-size.ts, run as a process: what it refuses, which key the recorder sees, and what its output holds.
// Each run starts the CLI three times against a local recorder; no model is called.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/prefix-size.ts");
const REAL_LOOKING_KEY = "sk-ant-api03-this-is-not-sent-anywhere-0123456789";

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the script with exactly `env` (plus PATH): no CLAUDE_CODE_ENTRYPOINT and nothing of the real state or key. */
async function script(env: Record<string, string>, ...args: string[]): Promise<Outcome> {
  try {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, timeout: 150_000, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const scratch = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `prefix-size-${name}-`));

interface Section {
  label: string;
  chars: number;
}
interface Report {
  seeded: boolean;
  keysSeenByRecorder: string[];
  runs: { run: string; total: number; system: { total: number; blocks: Section[] }; tools: { total: number; count: number; items: Section[] }; messages: { total: number; blocks: Section[] } }[];
}

describe("prefix-size refuses to start", () => {
  it("without ALFRED_STATE_DIR, and starts nothing", async () => {
    const workspace = path.join(scratch("a"), "ws");
    const outcome = await script({ ALFRED_WORKSPACE: workspace });
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.match(outcome.stderr, /ALFRED_STATE_DIR and ALFRED_WORKSPACE must both be set/);
    assert.equal(fs.existsSync(workspace), false);
  });

  it("without ALFRED_WORKSPACE, and starts nothing", async () => {
    const state = path.join(scratch("b"), "state");
    const outcome = await script({ ALFRED_STATE_DIR: state });
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.equal(fs.existsSync(state), false);
  });

  it("when the state directory is the default one", async () => {
    const home = scratch("home");
    const workspace = path.join(scratch("c"), "ws");
    const state = path.join(home, ".local", "state", "alfred");
    const outcome = await script({ HOME: home, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace });
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.match(outcome.stderr, /ALFRED_STATE_DIR .*default location/);
    assert.equal(fs.existsSync(state), false);
    assert.equal(fs.existsSync(workspace), false);
  });

  it("when the state directory is the default one named by XDG_STATE_HOME", async () => {
    const xdg = scratch("xdg");
    const outcome = await script({ XDG_STATE_HOME: xdg, ALFRED_STATE_DIR: path.join(xdg, "alfred"), ALFRED_WORKSPACE: path.join(scratch("d"), "ws") });
    assert.notEqual(outcome.code, 0);
    assert.equal(fs.existsSync(path.join(xdg, "alfred")), false);
  });

  it("when the workspace is the default one", async () => {
    const home = scratch("home2");
    const state = path.join(scratch("e"), "state");
    const outcome = await script({ HOME: home, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: path.join(home, "Alfred") });
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.match(outcome.stderr, /ALFRED_WORKSPACE .*default location/);
    assert.equal(fs.existsSync(path.join(home, "Alfred")), false);
    assert.equal(fs.existsSync(state), false);
  });
});

describe("prefix-size refuses a path that resolves into the default location", () => {
  /** A temporary HOME whose default state directory and workspace exist, each with a marker file that must stay the only thing in it. */
  function home() {
    const dir = fs.realpathSync(scratch("lnk"));
    const state = path.join(dir, ".local", "state", "alfred");
    const workspace = path.join(dir, "Alfred");
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    return { dir, state, workspace };
  }
  const entries = (dir: string) => fs.readdirSync(dir);

  it("when the state directory is a symlink to the default one", async () => {
    const h = home();
    const link = path.join(scratch("l1"), "state");
    fs.symlinkSync(h.state, link);
    const outcome = await script({ HOME: h.dir, ALFRED_STATE_DIR: link, ALFRED_WORKSPACE: path.join(scratch("w1"), "ws") }, "--seed");
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.deepEqual(entries(h.state), []);
  });

  it("when the state directory lies under a symlinked ancestor that points into the default one", async () => {
    const h = home();
    const link = path.join(scratch("l2"), "up");
    fs.symlinkSync(path.dirname(h.state), link);
    const outcome = await script({ HOME: h.dir, ALFRED_STATE_DIR: path.join(link, "alfred", "sub"), ALFRED_WORKSPACE: path.join(scratch("w2"), "ws") }, "--seed");
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.deepEqual(entries(h.state), []);
  });

  it("when the workspace is a symlink to the default one", async () => {
    const h = home();
    const link = path.join(scratch("l3"), "ws");
    fs.symlinkSync(h.workspace, link);
    const outcome = await script({ HOME: h.dir, ALFRED_STATE_DIR: path.join(scratch("s3"), "state"), ALFRED_WORKSPACE: link }, "--seed");
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.deepEqual(entries(h.workspace), []);
  });

  it("when the workspace lies under a symlinked ancestor that points into the default one", async () => {
    const h = home();
    const link = path.join(scratch("l4"), "up");
    fs.symlinkSync(h.workspace, link);
    const outcome = await script({ HOME: h.dir, ALFRED_STATE_DIR: path.join(scratch("s4"), "state"), ALFRED_WORKSPACE: path.join(link, "deeper", "ws") }, "--seed");
    assert.notEqual(outcome.code, 0);
    assert.equal(outcome.stdout, "");
    assert.deepEqual(entries(h.workspace), []);
  });

  it("still accepts scratch directories reached through a symlink that resolves outside the defaults", async () => {
    const real = fs.realpathSync(scratch("ok"));
    const link = path.join(scratch("ok-link"), "via");
    fs.symlinkSync(real, link);
    const outcome = await script({ HOME: home().dir, ALFRED_STATE_DIR: path.join(link, "state"), ALFRED_WORKSPACE: path.join(link, "ws") }, "--json");
    assert.equal(outcome.code, 0, outcome.stderr);
    assert.equal(JSON.parse(outcome.stdout).runs.length, 3);
  });
});

describe("prefix-size output", () => {
  let plain: Report;
  let seeded: Report;
  const stdout: string[] = [];

  before(async () => {
    const env = (dir: string) => ({ ALFRED_STATE_DIR: path.join(dir, "state"), ALFRED_WORKSPACE: path.join(dir, "ws"), ALFRED_ANTHROPIC_API_KEY: REAL_LOOKING_KEY });
    const [a, b] = await Promise.all([script(env(scratch("plain")), "--json"), script(env(scratch("seeded")), "--json", "--seed")]);
    for (const o of [a, b]) {
      assert.equal(o.code, 0, o.stderr);
      stdout.push(o.stdout);
    }
    plain = JSON.parse(a.stdout);
    seeded = JSON.parse(b.stdout);
  });

  it("never sends a real key to the recorder", () => {
    for (const [report, text] of [[plain, stdout[0]], [seeded, stdout[1]]] as const) {
      assert.ok(report.keysSeenByRecorder.length > 0);
      for (const key of report.keysSeenByRecorder) assert.notEqual(key, REAL_LOOKING_KEY);
      assert.ok(report.keysSeenByRecorder.every((key) => key.includes("dummy")));
      assert.equal(text?.includes(REAL_LOOKING_KEY), false);
    }
  });

  it("reports the three runs with a total that adds up and a line per section and tool", () => {
    assert.deepEqual(plain.runs.map((r) => r.run), ["Alfred's attended chat", "a bot's attended chat", "a task's run"]);
    for (const r of plain.runs) {
      assert.equal(r.total, r.system.total + r.tools.total + r.messages.total);
      assert.equal(r.tools.count, r.tools.items.length);
      assert.equal(r.tools.total, r.tools.items.reduce((n, t) => n + t.chars, 0));
      assert.ok(r.system.blocks.length > 0 && r.messages.blocks.length > 0);
    }
  });

  it("measures Alfred's plain chat a quarter or more below what was captured on 2026-12-04 (62k characters), with the rarely used tools deferred", () => {
    const chat = plain.runs[0];
    assert.ok(chat);
    // The tools of tasks, bots, watchers, computer access, friction and spend are loaded through ToolSearch since #459.
    assert.ok(chat.total < 62_000 * 0.75, `total ${chat.total}`);
    assert.ok(chat.tools.count >= 10 && chat.tools.count <= 20, `tools ${chat.tools.count}`);
    const names = chat.tools.items.map((t) => t.label);
    for (const name of ["Agent", "AskUserQuestion", "Grep", "ToolSearch", "mcp__alfred__deliver", "mcp__alfred__bot_ask"]) assert.ok(names.includes(name), name);
    for (const name of ["mcp__alfred__task_create", "mcp__alfred__spend_query", "mcp__alfred__watcher_propose", "mcp__alfred__friction_add"]) assert.equal(names.includes(name), false, `${name} is deferred`);
    assert.equal(names.some((n) => n.startsWith("mcp__alfred__computer_exec") || n === "mcp__alfred__save_media"), false);
  });

  it("with --seed lists the computer tools, the media tools and the deferred names block, and is larger", () => {
    const chat = seeded.runs[0];
    assert.ok(chat);
    const names = chat.tools.items.map((t) => t.label);
    for (const name of ["mcp__alfred__computer_exec", "mcp__alfred__computer_list", "mcp__alfred__computer_browse", "mcp__alfred__save_media", "ToolSearch"]) assert.ok(names.includes(name), name);
    assert.ok(chat.messages.blocks.some((b) => b.label.includes("The following deferred tools") && b.chars > 0));
    assert.ok(chat.total > (plain.runs[0]?.total ?? 0));
  });
});
