// A memory scan is recorded as a run of kind scan, with its cost and tokens by model, done or failed.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// store.ts and config.ts read these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-scan-runs-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { recordScan } = await import("./handler.ts");
const { ScanFailure } = await import("./memory-scan.ts");
const { readRunLog } = await import("../runs.ts");

const HAIKU = "claude-haiku-5-5";
const models = {
  modelCostUsd: { [HAIKU]: 0.0012 },
  modelTokens: { [HAIKU]: { input: 900, output: 80, cacheRead: 0, cacheWrite: 0, webSearches: 0 } },
};
const report = { files: 1, messages: 2, applied: [], conflicts: 0, dropped: 0, costUsd: 0.0012, models };

const scans = () => readRunLog().filter((r) => r.kind === "scan");

test("a scan that succeeded records its cost and tokens by model", async () => {
  await recordScan(async () => report);
  const [run] = scans();
  assert.equal(run?.status, "done");
  assert.equal(run?.costUsd, 0.0012);
  assert.deepEqual(run?.modelCostUsd, models.modelCostUsd);
  assert.deepEqual(run?.modelTokens, models.modelTokens);
});

test("a scan that failed after a result arrived records the same, and the error goes on", async () => {
  const before = scans().length;
  await assert.rejects(
    recordScan(async () => {
      throw new ScanFailure("extraction failed", 0.02, { modelCostUsd: { [HAIKU]: 0.02 }, modelTokens: { [HAIKU]: { input: 5000, output: 4, cacheRead: 0, cacheWrite: 0, webSearches: 0 } } });
    }),
    /extraction failed/,
  );
  const run = scans().at(before);
  assert.equal(run?.status, "failed");
  assert.equal(run?.costUsd, 0.02);
  assert.deepEqual(run?.modelCostUsd, { [HAIKU]: 0.02 });
  assert.equal(run?.modelTokens?.[HAIKU]?.input, 5000);
});

test("a scan that failed before the model was called, or that skipped, records no models; a skipped scan records nothing", async () => {
  const before = scans().length;
  await assert.rejects(recordScan(async () => Promise.reject(new Error("no lock"))), /no lock/);
  const run = scans().at(before);
  assert.equal(run?.status, "failed");
  assert.equal(run?.costUsd, 0);
  assert.equal("modelTokens" in (run ?? {}), false);
  assert.equal("modelCostUsd" in (run ?? {}), false);

  await recordScan(async () => ({ files: 0, messages: 0, applied: [], conflicts: 0, dropped: 0, costUsd: 0, skipped: "nothing new" }));
  assert.equal(scans().length, before + 1);
});
