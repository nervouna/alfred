import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/ui.yml", import.meta.url), "utf8");

test("every maintained PR and main push use the credential-free base controller", () => {
  assert.match(workflow, /pull_request:\n    branches: \[main\]\n  push:\n    branches: \[main\]\n  workflow_dispatch:/);
  assert.match(workflow, /options: \[full, cold\]/);
  assert.match(workflow, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.ok(workflow.includes("BASE_SHA: ${{ github.event.pull_request.base.sha || github.sha }}"));
  assert.ok(workflow.includes("HEAD_SHA: ${{ github.event.pull_request.head.sha || github.sha }}"));
  assert.ok(workflow.includes("https://codeload.github.com/nervouna/alfred/tar.gz/$BASE_SHA"));
  assert.match(workflow, /npm ci --ignore-scripts --no-fund --no-audit --cache/);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.equal(workflow.match(/contents: read/g)?.length, 1);
  assert.doesNotMatch(workflow, /pull_request_target|paths:|paths-ignore|self-hosted|actions\/checkout|secrets|environment:|\blive\b|continue-on-error/i);
  for (const block of workflow.matchAll(/run: \|\n((?: {10}.*\n?)+)/g)) {
    execFileSync("bash", ["-n"], { input: block[1]!.replace(/^ {10}/gm, "") });
  }
});

test("all full and cold shards publish only their own first-pass JSON for independent reconciliation", () => {
  for (const mode of ["full", "cold"]) {
    assert.ok(workflow.includes("node scripts/ios-ci/cli.ts matrix " + mode));
    assert.ok(workflow.includes("shard: ${{ fromJSON(needs.plan.outputs." + mode + ") }}"));
  }
  assert.equal(workflow.match(/runs-on: xcode-27/g)?.length, 2);
  assert.equal(workflow.match(/fail-fast: false/g)?.length, 2);
  assert.match(workflow, /node scripts\/ios-ci\/cli\.ts run "\$MODE" "\$SHARD" "\$RUNNER_TEMP\/reports"/);
  assert.ok(workflow.includes("path: ${{ runner.temp }}/reports/${{ matrix.shard }}.json"));
  assert.ok(workflow.includes("name: ui-${{ env.MODE }}-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}"));
  assert.ok(workflow.includes("pattern: ui-${{ env.MODE }}-${{ github.run_id }}-${{ github.run_attempt }}-*"));
  assert.match(workflow, /node scripts\/ios-ci\/cli\.ts aggregate "\$MODE" "\$RUNNER_TEMP\/reports"/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/mac-ui\.yml/);
  assert.match(workflow, /ui:\n    needs: \[plan, simulator, mac\]\n    if: always\(\)/);
  assert.match(workflow, /trials:\n    needs: \[plan, cold\]\n    if: always\(\)/);
  assert.ok(workflow.includes("MOBILE: ${{ needs.simulator.result }}"));
  assert.ok(workflow.includes("MAC: ${{ needs.mac.result }}"));
  assert.ok(workflow.includes("RECONCILED: ${{ steps.aggregate.outcome }}"));
});

test("the full job requires successful upstream jobs and Mac evidence for this head and attempt", () => {
  const code = /<<'GATE'[^\n]*\n([\s\S]*?)\n          GATE/.exec(workflow)?.[1];
  assert.ok(code);
  const head = "b".repeat(40);
  const valid = {
    MODE: "full", PLAN: "success", MOBILE: "success", RECONCILED: "success",
    HEAD_SHA: head, MAC: "success", MAC_SHA: head, MAC_ATTEMPT: "2", GITHUB_RUN_ATTEMPT: "2", MAC_SECONDS: "0.875",
  };
  function verify(change: Record<string, string>) {
    return spawnSync(process.execPath, ["--input-type=module"], { input: code, env: { ...valid, ...change } }).status;
  }
  assert.equal(verify({}), 0);
  for (const job of ["PLAN", "MOBILE", "RECONCILED", "MAC"]) {
    for (const state of ["", "skipped", "cancelled", "failure"]) assert.equal(verify({ [job]: state }), 1);
  }
  assert.equal(verify({ MAC_SHA: "a".repeat(40) }), 1);
  assert.equal(verify({ MAC_ATTEMPT: "1" }), 1);
  for (const time of ["", "-1", "NaN", "Infinity", "1s"]) assert.equal(verify({ MAC_SECONDS: time }), 1);
  assert.equal(verify({ MODE: "cold", MAC: "skipped", MAC_SHA: "", MAC_SECONDS: "" }), 0);
  assert.equal(verify({ MODE: "cold", MOBILE: "failure" }), 1);
});
