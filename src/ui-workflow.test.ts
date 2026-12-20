import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/ui.yml", import.meta.url), "utf8");
const live = readFileSync(new URL("../.github/workflows/ui-live.yml", import.meta.url), "utf8");

function inlineScript(source: string, name: string) {
  const match = new RegExp("<<'" + name + "'[^\\n]*\\n([\\s\\S]*?)\\n          " + name + "\\n").exec(source);
  assert.ok(match?.[1]);
  return match[1];
}

test("only an isolated read-only metadata job receives the ephemeral run token", () => {
  for (const source of [workflow, live]) {
    const job = source.split("\n  metadata:\n")[1]!.split("\n  plan:\n")[0]!;
    assert.match(job, /runs-on: ubuntu-latest/);
    assert.match(job, /permissions:\n      actions: read\n    outputs:/);
    assert.match(job, /steps:\n      - id: dispatch\n        env:\n          ACTIONS_READ_TOKEN: \$\{\{ github\.token \}\}/);
    assert.equal(source.match(/github\.token/g)?.length, 1);
    assert.equal(source.match(/actions: read/g)?.length, 1);
    assert.doesNotMatch(job, /uses:|checkout|artifact|secrets\.|environment:|scripts\/|npm |ALFRED_OPENAI_API_KEY/);
    assert.doesNotMatch(source.replace(job, ""), /ACTIONS_READ_TOKEN|api\.github\.com|timing\.json/);
    assert.match(source, /plan:\n    needs: metadata\n    if: \*dispatch/);
    assert.ok(job.includes("timing: ${{ steps.dispatch.outputs.timing }}"));
    assert.ok(source.includes("timing: ${{ needs.metadata.outputs.timing }}"));
    assert.ok(source.includes("TIMING: ${{ needs.plan.outputs.timing }}"));
    for (const script of ["METADATA", "ELAPSED"]) {
      assert.equal(inlineScript(source, script), inlineScript(workflow, script));
    }
  }
  assert.ok(live.includes("HEAD_SHA: ${{ github.sha }}"));
  assert.match(live, /metadata:\n    if: &dispatch/);
  assert.equal(workflow.split("startsWith(needs.plan.outputs.timing, format('{0}:{1}:', github.run_id, github.run_attempt))").length, 3);
  assert.match(workflow, /mac:\n    needs: plan\n    if: \*full/);
});

test("dispatch timing binds the public API response to this attempt and PR head before publishing", () => {
  const head = "a".repeat(40);
  const merge = "b".repeat(40);
  const now = Date.parse("2026-12-20T00:00:00Z");
  const run = { id: 12, run_attempt: 1, head_sha: head, created_at: "2026-12-19T23:58:00Z", run_started_at: "2026-12-19T23:59:00Z" };
  const code = inlineScript(workflow, "METADATA");
  function query(change: Record<string, unknown>, attempt = "1", status = 200, token = "synthetic") {
    const setup = [
      "Date.now = () => " + now + ";",
      "globalThis.fetch = async (url, options) => {",
      '  if (url !== "https://api.github.com/repos/nervouna/alfred/actions/runs/12/attempts/" + process.env.GITHUB_RUN_ATTEMPT ||',
      '      options.redirect !== "error" || options.headers.Authorization !== "Bearer synthetic") throw new Error();',
      "  return { status: " + status + ", json: async () => (" + JSON.stringify({ ...run, ...change }) + ") };",
      "};",
    ];
    return spawnSync(process.execPath, ["--input-type=module"], {
      input: setup.join("\n") + "\n" + code, encoding: "utf8",
      env: { GITHUB_RUN_ID: "12", GITHUB_RUN_ATTEMPT: attempt, HEAD_SHA: head, GITHUB_SHA: merge, ACTIONS_READ_TOKEN: token },
    });
  }
  assert.equal(query({}).stdout, "timing=12:1:" + (now - 120000) + "\n");
  assert.equal(query({ run_attempt: 2 }, "2").stdout, "timing=12:2:" + (now - 60000) + "\n");
  for (const result of [
    query({ id: 13 }), query({ run_attempt: 2 }), query({ head_sha: merge }), query({ head_sha: null }),
    query({ created_at: null }), query({ created_at: "invalid" }), query({ created_at: "2020-01-01T00:00:00Z" }),
    query({ created_at: "2026-12-20T00:00:01Z" }), query({ run_attempt: 2, run_started_at: null }, "2"),
    query({}, "1", 403), query({}, "1", 302), query({}, "1", 200, ""),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /synthetic|2026-12-19/);
  }
});

test("the final summary rejects inherited timing from a previous attempt", () => {
  const code = inlineScript(workflow, "ELAPSED");
  const now = Date.now();
  function measure(timing: string) {
    return spawnSync(process.execPath, ["--input-type=module"], {
      input: "Date.now = () => " + now + ";\n" + code, encoding: "utf8",
      env: { GITHUB_RUN_ID: "12", GITHUB_RUN_ATTEMPT: "2", TIMING: timing },
    });
  }
  assert.equal(measure("12:2:" + (now - 30000)).stdout, "Dispatch to summary including queue (ms) 30000\n");
  for (const value of ["", "12:2:1", "12:2:bad", "12:2:" + (now + 1), "13:2:" + now, "12:1:" + now]) {
    assert.equal(measure(value).status, 1);
  }
});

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
});

test("both workflow documents are checked on the runner and their shell blocks parse", () => {
  assert.match(workflow, /YAML\.safe_load_file/);
  assert.ok(workflow.includes('"$source_root"/.github/workflows/ui*.yml'));
  for (const source of [workflow, live]) {
    const scripts = [...source.matchAll(/run: \|\n((?: {10}.*\n?)+)/g)];
    assert.ok(scripts.length > 0);
    for (const block of scripts) execFileSync("bash", ["-n"], { input: block[1]!.replace(/^ {10}/gm, "") });
  }
});

test("live acceptance requires one explicit main dispatch and isolates the provider step", () => {
  assert.match(live, /^on:\n  workflow_dispatch:\n    inputs:\n      mode:/m);
  assert.match(live, /options: \[live\]/);
  assert.doesNotMatch(live, /pull_request|workflow_call|push:|schedule:|actions\/checkout|self-hosted|continue-on-error/);
  assert.match(live, /^permissions: \{\}$/m);
  assert.ok(live.includes("github.event_name == 'workflow_dispatch' && inputs.mode == 'live'"));
  assert.ok(live.includes("github.ref == 'refs/heads/main' && github.run_attempt == '1'"));
  assert.ok(live.includes("github.workflow_sha == github.sha"));
  assert.ok(live.includes("github.workflow_ref == 'nervouna/alfred/.github/workflows/ui-live.yml@refs/heads/main'"));
  assert.ok(live.includes("node scripts/ios-ci/cli.ts matrix live"));
  assert.ok(live.includes("select(.live == true)"));
  assert.ok(live.includes("select(.live == false)"));
  assert.equal(live.match(/secrets\./g)?.length, 1);
  assert.equal(live.match(/environment:/g)?.length, 1);
  assert.equal(live.match(/ALFRED_OPENAI_API_KEY/g)?.length, 2);
  const provider = live.split("\n  provider:\n")[1]!.split("\n  mac:\n")[0]!;
  assert.match(provider, /needs: plan\n    if: \*dispatch\n    environment: ui-live/);
  assert.ok(provider.includes("include: ${{ fromJSON(needs.plan.outputs.provider) }}"));
  assert.ok(provider.includes("ALFRED_OPENAI_API_KEY: ${{ secrets.ALFRED_OPENAI_API_KEY }}"));
  assert.match(provider, /if: matrix\.live == true\n        env:\n          ALFRED_OPENAI_API_KEY:/);
  assert.match(provider, /exec node scripts\/ios-ci\/cli\.ts run live "\$SHARD" "\$RUNNER_TEMP\/reports"/);
  assert.match(live, /needs: \[plan, fixture, provider, mac\]\n    if: always\(\)/);
  assert.match(live, /node scripts\/ios-ci\/cli\.ts aggregate live "\$RUNNER_TEMP\/reports"/);
  assert.ok(live.includes("pattern: ui-live-${{ github.run_id }}-${{ github.run_attempt }}-*"));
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

test("live acceptance cannot be satisfied by only one half of its matrix or a stale Mac result", () => {
  const code = /<<'GATE'[^\n]*\n([\s\S]*?)\n          GATE/.exec(live)?.[1];
  assert.ok(code);
  const head = "a".repeat(40);
  const valid = {
    FIXTURE: "success", PROVIDER: "success", RECONCILED: "success", MAC: "success",
    GITHUB_SHA: head, MAC_SHA: head, MAC_ATTEMPT: "1", MAC_SECONDS: "1.5",
  };
  function verify(change: Record<string, string>) {
    return spawnSync(process.execPath, ["--input-type=module"], { input: code, env: { ...valid, ...change } }).status;
  }
  assert.equal(verify({}), 0);
  for (const job of ["FIXTURE", "PROVIDER", "RECONCILED", "MAC"]) {
    for (const state of ["", "skipped", "cancelled", "failure"]) assert.equal(verify({ [job]: state }), 1);
  }
  assert.equal(verify({ MAC_SHA: "b".repeat(40) }), 1);
  assert.equal(verify({ MAC_ATTEMPT: "2" }), 1);
  assert.equal(verify({ MAC_SECONDS: "Infinity" }), 1);
});
