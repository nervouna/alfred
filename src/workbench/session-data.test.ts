import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const reader = `
  import assert from "node:assert/strict";
  import fs from "node:fs";
  import { registerHooks } from "node:module";
  import path from "node:path";

  const { workspace, link, real, outside } = JSON.parse(fs.readFileSync(0, "utf8"));
  const engines = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
  const attempts = [];
  if (process.argv[1] === "blocked") {
    const prefixes = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/", "@mariozechner/pi-", "pi-", "chord-"];
    registerHooks({
      resolve(name, context, next) {
        if (prefixes.some(prefix => name.startsWith(prefix))) {
          attempts.push(name);
          throw new Error("Unavailable engine: " + name);
        }
        return next(name, context);
      },
    });
    for (const name of engines) await assert.rejects(import(name), { message: "Unavailable engine: " + name });
    assert.deepEqual(attempts, engines);
    attempts.length = 0;
  } else {
    for (const name of engines) assert.ok(import.meta.resolve(name).startsWith("file:"));
  }

  const { createHandler } = await import("./src/workbench/server.ts");
  const { listSessions, readTranscript } = await import("./src/workbench/data.ts");
  const sessions = listSessions(workspace);
  assert.deepEqual(sessions.map(s => s.file), [real.file, link.file]);
  assert.deepEqual(listSessions(fs.realpathSync(workspace)), [sessions[0]]);
  assert.deepEqual(listSessions(path.join(workspace, "missing")), []);
  const handle = createHandler({ workspace });
  async function get(url, expected) {
    let status;
    let body;
    await handle({ method: "GET", url, headers: {} }, {
      once() {},
      writeHead(code) { status = code; },
      end(value) { body = String(value); },
    });
    assert.equal(status, expected, url);
    return body;
  }
  const index = await get("/sessions", 200);
  for (const { file, id, text } of [link, real]) {
    assert.ok(index.includes("/sessions/" + id));
    assert.deepEqual(readTranscript(file), {
      entries: [{ at: undefined, role: "user", sidechain: false, text }],
      truncated: false,
    });
    const page = await get("/sessions/" + id, 200);
    assert.ok(page.includes("&lt;" + text.slice(1, -1) + "&gt;"));
    assert.ok(!page.includes(text));
  }
  assert.ok(!index.includes(outside.id));
  const denied = await get("/sessions/" + outside.id, 404);
  assert.ok(!denied.includes(outside.text));
  await get("/api/runs", 401);
  assert.deepEqual(attempts, []);

  const { transcriptDirs } = await import("./src/agent/transcript-dirs.ts");
  const config = path.join(process.env.ALFRED_STATE_DIR, "claude");
  assert.deepEqual(transcriptDirs(config, workspace), [path.dirname(link.file), path.dirname(real.file)]);
  if (process.argv[1] === "installed") {
    const scanner = await import("./src/agent/memory-scan.ts");
    assert.equal(scanner.transcriptDirs, transcriptDirs);
  }
`;

test("the workbench reads only this workspace's sessions with and without the agent engines", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-sessions-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  const target = path.join(root, "real workspace");
  const workspace = path.join(root, "workspace.link");
  fs.mkdirSync(target);
  fs.symlinkSync(target, workspace);

  function transcript(cwd: string, id: string, text: string) {
    const dir = path.join(state, "claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, id + ".jsonl");
    const source = JSON.stringify({ type: "user", message: { content: text } }) + "\n";
    fs.writeFileSync(file, source);
    return { file, id, text, source };
  }

  const link = transcript(workspace, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "<linked>");
  const real = transcript(target, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "<resolved>");
  const outside = transcript(root, "cccccccc-cccc-cccc-cccc-cccccccccccc", "unrelated");
  fs.utimesSync(link.file, 1, 1);
  const files = fs.readdirSync(root, { recursive: true }).sort();
  for (const mode of ["installed", "blocked"]) {
    const child = spawnSync(process.execPath, [
      "--permission", "--allow-fs-read=.", "--allow-fs-read=" + root, "--input-type=module", "-e", reader, mode,
    ], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env: { HOME: root, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace },
      input: JSON.stringify({ workspace, link, real, outside }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(child.status, 0, mode + ": " + child.stderr);
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), files);
    for (const { file, source } of [link, real, outside]) assert.deepEqual(fs.readFileSync(file), Buffer.from(source));
  }
});
