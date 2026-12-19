import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewIOS } from "../scripts/review-ios.ts";
import { serviceCommand, liveOutput } from "../scripts/ios-ci/driver.ts";
import { environment, queueEnvironment } from "../scripts/ios-ci/host.ts";
import { inventory, liveMatrix } from "../scripts/ios-ci/inventory.ts";
import { invocation } from "../scripts/ios-ci/isolation.ts";
import { receiveInput, serveInput, takeInput } from "../scripts/ios-ci/live.ts";
import { eventIdentity } from "../scripts/ios-ci/session.ts";

const sha = "b".repeat(40);
const marker = "synthetic-provider-input";
const env = {
  GITHUB_REPOSITORY: "nervouna/alfred", GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha,
  GITHUB_WORKFLOW_SHA: sha, GITHUB_WORKFLOW_REF: "nervouna/alfred/.github/workflows/ui-live.yml@refs/heads/main",
  GITHUB_RUN_ID: "44", GITHUB_RUN_ATTEMPT: "1", GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted",
};
const event = { ref: env.GITHUB_REF, repository: { full_name: env.GITHUB_REPOSITORY, private: false }, inputs: { mode: "live" } };

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ui-input-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("live mode binds the one main dispatch to the protected workflow and the same trusted commit", () => {
  assert.deepEqual(eventIdentity(env, event, "live"), { base: sha, head: sha, run: "44", attempt: "1" });
  for (const patch of [
    { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_EVENT_NAME: "push" }, { GITHUB_EVENT_NAME: "pull_request_target" },
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_WORKFLOW_SHA: "a".repeat(40) }, { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_WORKFLOW_REF: "nervouna/alfred/.github/workflows/ui.yml@refs/heads/main" }, { RUNNER_ENVIRONMENT: "self-hosted" },
  ]) assert.throws(() => eventIdentity({ ...env, ...patch }, event, "live"));
  for (const patch of [
    { ref: "refs/tags/main" }, { inputs: undefined }, { inputs: { mode: "cold" } }, { inputs: { mode: "live", sha } },
    { repository: { full_name: "someone/else", private: false } },
  ]) assert.throws(() => eventIdentity(env, { ...event, ...patch }, "live"));
});

test("only the authorized live matrix advertises paid jobs and no matrix consumes a provider input", t => {
  const file = join(scratch(t), "event.json");
  writeFileSync(file, JSON.stringify(event));
  function matrix(mode: string, variables: NodeJS.ProcessEnv) {
    const result = spawnSync(process.execPath, ["scripts/ios-ci/cli.ts", "matrix", mode], {
      encoding: "utf8", env: { GITHUB_EVENT_PATH: file, ...variables }, timeout: 15_000,
    });
    assert.ok(!result.stderr.includes(marker) && !result.stdout.includes(marker));
    return result;
  }
  for (const mode of ["full", "cold", "live"]) {
    const vars = mode === "live" ? env : {};
    const result = matrix(mode, vars);
    assert.equal(result.status, 0);
    const plan = JSON.parse(result.stdout);
    if (mode === "live") assert.deepEqual(plan, liveMatrix(inventory(".")));
    else assert.equal(plan.length, mode === "full" ? 10 : 3);
    assert.equal(matrix(mode, { ...vars, ALFRED_OPENAI_API_KEY: marker }).status, 1);
  }
  assert.equal(matrix("live", { ...env, GITHUB_EVENT_NAME: "push" }).status, 1);
});

test("the private input is consumed exactly once, only for the verified session, and closed on every exit", async t => {
  for (const scenario of ["once", "changed", "abort", "startup"]) {
    const root = scratch(t);
    const cancel = new AbortController();
    const stop = await serveInput(root, "session", marker, cancel.signal);
    try {
      if (scenario === "once") {
        assert.equal(await receiveInput(root, "session", cancel.signal), marker);
        await assert.rejects(receiveInput(root, "session", cancel.signal));
      } else if (scenario === "changed") {
        await assert.rejects(receiveInput(root, "different", cancel.signal));
      } else if (scenario === "abort") {
        cancel.abort();
        await assert.rejects(receiveInput(root, "session", cancel.signal));
      }
    } finally {
      await stop();
    }
    assert.deepEqual(readdirSync(root), []);
  }
});

test("only the live app-dev environment gets the key and only its paired test gets the profile", async () => {
  const request: NodeJS.ProcessEnv = { ALFRED_OPENAI_API_KEY: marker };
  assert.throws(() => takeInput({}, true));
  assert.throws(() => takeInput({ ALFRED_OPENAI_API_KEY: marker }, false));
  const key = takeInput(request, true);
  assert.equal(request.ALFRED_OPENAI_API_KEY, undefined);
  const service = serviceCommand("/tmp/scratch", ["--seed-bot"], key);
  assert.ok(service.argv.includes("--ui-live"));
  assert.equal(service.env.ALFRED_OPENAI_API_KEY, marker);
  assert.equal(service.env.ALFRED_PROVIDER, "openai");
  const other = [service.argv, serviceCommand("/tmp/scratch", []), environment("sdk"), queueEnvironment("queue", "sdk")];
  assert.ok(!JSON.stringify(other).includes(marker));
  const lease = { session: "one", commit: sha, isolated: true, scratch: true, udid: "device", queued: true };
  const calls: string[][] = [];
  const pairing = {
    version: 1, server: "http://127.0.0.1:8787", access: { clientId: "app-dev.access", clientSecret: "synthetic" },
    device: { id: "abc234", token: "x".repeat(43) },
  };
  await reviewIOS({
    verify: async () => lease,
    run: async (_, argv, extra) => {
      const command = invocation("sdk", "/tmp/app", argv, extra);
      assert.ok(!JSON.stringify(command).includes(marker));
      calls.push(command.argv);
      return 0;
    },
  }, sha, { kind: "hosted", stage: "test", profile: "openai", selector: "AlfredUITests/ShareUITests", bundle: "test", pairing: async () => pairing });
  assert.equal(calls.length, 2);
  assert.ok(!calls[0]!.join(" ").includes("ALFRED_UI_PROFILE"));
  assert.ok(calls[1]!.join(" ").includes("TEST_RUNNER_ALFRED_UI_PROFILE=openai"));
  assert.throws(() => invocation("sdk", "app", ["xcodebuild", "build-for-testing"], { TEST_RUNNER_ALFRED_UI_PROFILE: "openai" }));
});

test("service evidence requires completed answers, the expected stops and one bounded shutdown record", async () => {
  const evidence = { model: "gpt-6-luna", requests: 5, answers: 2, stopped: 1 };
  for (const scenario of ["pass", "missing", "failed", "early", "duplicate", "stale", "extra", "no-answer"]) {
    const report = liveOutput({ answers: 2, stopped: 1 });
    const record = "[ui-live] " + JSON.stringify(evidence) + "\n";
    if (scenario === "early") report.feed(record);
    report.feed("[ui-live] done\n[ui-li");
    report.feed("ve] stopped\n[ui-live] done\n");
    await report.ready;
    if (scenario === "failed") report.feed("[ui-live] failed\n");
    if (scenario === "stale") report.feed(record.replace("luna", "other"));
    else if (scenario === "extra") report.feed(record.replace("}", ',"private":1}'));
    else if (scenario === "no-answer") report.feed(record.replace('"answers":2', '"answers":1'));
    else if (scenario !== "missing" && scenario !== "early") report.feed(record);
    if (scenario === "duplicate") report.feed(record);
    if (scenario === "pass") assert.deepEqual(report.finish(), evidence);
    else assert.throws(() => report.finish());
  }
});
