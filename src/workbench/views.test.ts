// The workbench's run page, on a record with and without tokens.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { RunRecord } from "../runs.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-views-")));
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { runPage, runsPage } = await import("./views.ts");

const record = (patch: Partial<RunRecord>): RunRecord => ({ id: "r1", kind: "task", title: "A run", status: "done", startedAt: "2026-11-25T10:00:00.000Z", costUsd: 1.01, toolCalls: 0, files: [], ...patch });
const page = (r: RunRecord) => runPage({ record: r, children: [], live: false, now: Date.parse("2026-11-25T11:00:00.000Z"), nonce: "n" });

test("a run page shows the tokens per model under 按模型 when the record has them", () => {
  const html = page(
    record({
      modelCostUsd: { "claude-opus-5-5": 1, "claude-haiku-5-5": 0.01 },
      modelTokens: {
        "claude-opus-5-5": { input: 812, output: 34100, cacheRead: 1_200_000, cacheWrite: 5000, webSearches: 2, thinking: 900 },
        "claude-haiku-5-5": { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, webSearches: 0 },
      },
    }),
  );
  assert.match(html, /<dt>按模型<\/dt>/);
  assert.match(html, /opus-5-5 \$1\.00 · 输入 812 · 输出 34\.1k（含思考 900） · 缓存读 1\.2M · 缓存写 5\.0k · 联网搜索 2/);
  assert.match(html, /haiku-5-5 \$0\.010 · 输入 10 · 输出 20 · 缓存读 0 · 缓存写 0/);
  assert.ok(html.indexOf("opus-5-5") < html.indexOf("haiku-5-5"), "the most expensive model first");
});

test("the runs list labels an ask run 被问, and a chat run with a parent and no task keeps no label", () => {
  const list = (r: RunRecord) => runsPage({ runs: [r], offset: 0, live: false, now: Date.parse("2026-11-25T11:00:00.000Z"), nonce: "n" });
  const asked = list(record({ id: "b7x4kq", kind: "ask", botId: "x", parentRunId: "k7m2qa", askedBy: "alfred", title: "关注列表" }));
  assert.match(asked, /被问/);
  assert.doesNotMatch(list(record({ id: "h6w4tz", parentRunId: "k7m2qa", title: "关注列表" })), /被问/);
});

test("a run page without tokens shows the costs per model as before, and nothing of tokens", () => {
  const html = page(record({ modelCostUsd: { "claude-opus-5-5": 1, "claude-haiku-5-5": 0.01 } }));
  assert.match(html, /<dt>按模型<\/dt><dd>opus-5-5 \$1\.00 · haiku-5-5 \$0\.010<\/dd>/);
  assert.doesNotMatch(html, /输入|缓存读/);
  assert.doesNotMatch(page(record({})), /按模型/);
});
