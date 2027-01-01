// Rules about the repository's own code that a change could break without any other test noticing.
// Each failure message says what to do instead.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { reviewIOS, type IOSReviewRunner } from "../scripts/review-ios.ts";

const ROOT = path.join(import.meta.dirname, "..");

/** Tracked files matching git pathspecs (a `*` crosses directories). */
function tracked(...pathspecs: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...pathspecs], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
}

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

function checkQueryCallers(files: string[], read: (file: string) => string) {
  const importsQuery = /import\s*\{[^}]*\bquery\b[^}]*\}\s*from\s*"@anthropic-ai\/claude-agent-sdk"/;
  const deferredQuery = /\{[^{}]*\bquery\b[^{}]*\}\s*=\s*await\s+import\s*\(\s*["']@anthropic-ai\/claude-agent-sdk["']\s*\)/;
  const callers = files.filter(file => {
    if (file.endsWith(".test.ts")) return false;
    const source = read(file);
    return importsQuery.test(source) || deferredQuery.test(source);
  });
  for (const file of callers) {
    assert.match(
      read(file),
      // agentEnv(provider) for a run whose profile is resolved apart (#603), agentEnv() for the instance's.
      /\benv: agentEnv\((provider)?\)/,
      `${file} calls query without env: agentEnv(). Without it the SDK hands the Claude Code subprocess this process's environment, ` +
        "and a CLAUDE_CODE_ENTRYPOINT inherited from a Claude Code session makes the API refuse the key.",
    );
  }
  return callers;
}

test("every module that calls the SDK's query passes env: agentEnv(), for the run's provider or the instance's", () => {
  const callers = checkQueryCallers(tracked("src/*.ts"), read);
  assert.ok(callers.length >= 4, `found only ${callers.join(", ")}`);
});

test("deferred query callers need the same environment while an SDK availability check imports no query", () => {
  const check = (source: string) => checkQueryCallers(["fixture.ts"], () => source);
  const preflight = 'await import("@anthropic-ai/claude-agent-sdk");';
  const caller = "const { query } = " + preflight;
  assert.deepEqual(check(preflight), []);
  assert.deepEqual(check(caller + "\nquery({ options: { env: agentEnv() } });"), ["fixture.ts"]);
  assert.throws(() => check(caller + "\nquery({ options: {} });"), /fixture\.ts calls query without env: agentEnv/);
});

test("no module names a Claude model ID: a tier becomes an ID only through the active provider's profile in config.ts", () => {
  const files = tracked("src/*.ts", "scripts/*.ts").filter((file) => !file.endsWith(".test.ts") && file !== "src/agent/config.ts" && file !== "scripts/auto-mode-probe.ts");
  assert.ok(files.length > 10, `found only ${files.join(", ")}`);
  for (const file of files) {
    assert.doesNotMatch(read(file), /["'`]claude-(sonnet|opus|haiku)-/, `${file} names a Claude model ID. Use MODELS from src/agent/config.ts, which follows ALFRED_PROVIDER, or the run's profile's models.`);
  }
});

test("a view both apps draw has no #if on the platform", () => {
  const files = tracked("ios/SharedUI/*.swift");
  assert.ok(files.length > 0, "ios/SharedUI has Swift files");
  for (const file of files) {
    read(file)
      .split("\n")
      .forEach((line, i) => {
        assert.doesNotMatch(
          line,
          /^\s*#(if|elseif)\b.*\b(os|canImport|targetEnvironment)\(/,
          `${file}:${i + 1}: split a view that differs by platform into per-platform files (as ios/Alfred/Chat/Surface.swift does) instead of #if`,
        );
      });
  }
});

test("the Mac app hands the system only web links and its own settings pane", () => {
  const why = "files in the workspace are written by the agent, and one opened by another app or Launch Services runs outside Alfred's boundaries";
  for (const file of tracked("ios/AlfredMac/*.swift", "ios/SharedUI/*.swift")) {
    const lines = read(file).split("\n");
    lines.forEach((line, i) => {
      const where = `${file}:${i + 1}`;
      assert.doesNotMatch(line, /activateFileViewerSelecting|selectFile\(|openApplication|openFile|\.open\(\s*\[/, `${where}: show the file inertly in the app instead: ${why}`);
      if (/NSWorkspace\.shared\.open\(/.test(line)) {
        const guard = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
        assert.match(guard, /WebLink\.opens\(|"x-apple\.systempreferences:/, `${where}: open only a URL that WebLink.opens accepts: ${why}`);
      }
      if (/OpenURLAction\s*\{/.test(line)) {
        assert.match(line, /WebLink\.opens\(/, `${where}: an OpenURLAction passes only what WebLink.opens accepts: ${why}`);
      }
    });
  }
});

test("relative imports name the .ts file", () => {
  const jsImport = /(?:from\s*|import\s*\(\s*)["'](\.{1,2}\/[^"']*)\.js["']/;
  for (const file of tracked("src/*.ts", "scripts/*.ts", "runner/*.ts")) {
    read(file)
      .split("\n")
      .forEach((line, i) => {
        const found = jsImport.exec(line);
        assert.equal(found, null, `${file}:${i + 1}: import ${found?.[1]}.ts: Node runs the TypeScript directly and has no .js to load, though tsc accepts either`);
      });
  }
});

test("Codex can find the repository and iOS maintenance instructions", () => {
  const nested = ["ios/AGENTS.md", "ios/Alfred/AGENTS.md", "ios/AlfredUITests/AGENTS.md"];
  assert.deepEqual(tracked("AGENTS.md", "*/AGENTS.md"), ["AGENTS.md", ...nested]);
  const root = read("AGENTS.md");
  for (const file of nested) {
    assert.ok(root.includes(file), `Link to ${file} from AGENTS.md`);
  }
});

test("XcodeGen excludes maintenance instructions from the app and UI tests", () => {
  const project = read("ios/project.yml");
  for (const target of ["Alfred", "AlfredUITests"]) {
    assert.ok(project.includes(`- path: ${target}\n        excludes: [AGENTS.md]`), `Exclude AGENTS.md from ${target}`);
  }
});

test("Git and container builds exclude root-local maintenance files", () => {
  const paths = [".dev-utilities/example", ".dev-utilities/nested/example"];
  const ignored = execFileSync("git", ["check-ignore", "--", ...paths], { cwd: ROOT, encoding: "utf8" });
  assert.deepEqual(ignored.trim().split("\n"), paths);
  assert.match(read(".containerignore"), /^\.dev-utilities$/m);
});

test("delivery requires independent approval and both Codex reviews on the reviewed head", () => {
  const rules = read("AGENTS.md");
  assert.ok(rules.includes("Use the `deliver` skill in Persistent mode"));
  assert.ok(rules.includes("verify that this work created or commissioned the branch"));
  assert.ok(rules.includes("match the saved handoff to the repository, branch and head"));
  assert.ok(rules.includes("Require explicit independent approval"));
  assert.ok(rules.includes("Require both GitHub Codex reviews (code and security) on the exact final commit"));
  assert.ok(rules.includes("gh pr merge --squash --match-head-commit <reviewed-sha>"));
  const template = read(".github/pull_request_template.md");
  for (const field of ["Reviewer", "Head SHA", "Evidence", "Verdict"]) {
    assert.ok(template.includes(`- ${field}`), `Record ${field} on the PR`);
  }
});

test("the deployment skill separates Home recovery from container commands", () => {
  const root = ".agents/skills/deploy";
  const skill = read(root + "/SKILL.md");
  const home = "../../../docs/home.md";
  const container = "references/container.md";
  assert.ok(skill.includes("(" + home + ")"));
  assert.ok(skill.includes("(" + container + ")"));
  assert.match(read(path.join(root, home)), /^## Recovery$/m);
  assert.match(read(path.join(root, container)), /deploy\/update\.sh/);
  assert.doesNotMatch(skill, /deploy\/update\.sh|podman (?:exec|start|restart)/);
});

test("both iOS review paths use the trusted isolation check", () => {
  for (const file of ["AGENTS.md", ".agents/skills/app-test/SKILL.md", ".agents/skills/api-contract/SKILL.md"]) {
    const instructions = read(file);
    const gate = instructions.indexOf("scripts/review-ios.ts");
    assert.ok(gate !== -1, `${file}: direct candidate reviews to scripts/review-ios.ts`);
    const firstBuild = instructions.search(/swift test|xcodegen generate|xcodebuild/);
    assert.ok(firstBuild === -1 || gate < firstBuild, `${file}: require isolation before the first build`);
  }
});

const commit = "a".repeat(40);
const scratchPairing = {
  version: 1,
  server: "http://127.0.0.1:8787",
  access: { clientId: "app-dev.access", clientSecret: "synthetic" },
  device: { id: "abc234", token: "x".repeat(43) },
};

function syntheticRunner() {
  const lease = { session: "one", commit, isolated: true, scratch: true, udid: "sim-1" };
  const calls: { session: string; argv: string[]; env: Record<string, string> }[] = [];
  const runner: IOSReviewRunner = {
    async verify(revision) {
      assert.equal(revision, commit);
      return { ...lease };
    },
    async run(session, argv, env) {
      calls.push({ session, argv, env });
      return 0;
    },
  };
  return { lease, calls, runner };
}

test("missing or unverifiable isolation leaves both paths pending before any candidate work", async () => {
  const ui = { kind: "ui", group: "ChatUITests", pairing: async () => assert.fail("no service needed") } as const;
  for (const check of [{ kind: "contract" }, { kind: "package" }, { kind: "app" }, ui] as const) {
    await assert.rejects(reviewIOS(undefined, commit, check), /pending/);
    const { runner, lease, calls } = syntheticRunner();
    for (const change of [{ isolated: false }, { scratch: false }, { commit: "b".repeat(40) }, { session: "" }]) {
      runner.verify = async () => ({ ...lease, ...change });
      await assert.rejects(reviewIOS(runner, commit, check), /pending/);
    }
    runner.verify = async () => undefined;
    await assert.rejects(reviewIOS(runner, commit, check), /pending/);
    runner.verify = async () => {
      throw new Error("offline");
    };
    await assert.rejects(reviewIOS(runner, commit, check), /pending/);
    assert.deepEqual(calls, []);
  }
});

test("the contract review runs package tests, generation and an unsigned compile on the verified runner", async () => {
  const { runner, calls } = syntheticRunner();
  await reviewIOS(runner, commit, { kind: "contract" });
  assert.deepEqual(calls.map(({ argv }) => argv), [
    ["npm", "run", "check"],
    ["npm", "test"],
    ["swift", "test", "--package-path", "ios/AlfredKit"],
    ["xcodegen", "generate", "--spec", "ios/project.yml"],
    ["xcodebuild", "-project", "ios/Alfred.xcodeproj", "-scheme", "Alfred", "-destination", "generic/platform=iOS Simulator",
      "-derivedDataPath", "ios/build", "CODE_SIGNING_ALLOWED=NO", "build"],
  ]);
  for (const call of calls) {
    assert.equal(call.session, "one");
    assert.deepEqual(call.env, {});
  }
});

test("the scratch service stays separate through the queued signed build and pairs only the UI run", async () => {
  const { runner, calls } = syntheticRunner();
  const devices = new Set<string>();
  const pairing = async () => {
    assert.equal(calls.length, 2);
    devices.add(scratchPairing.device.token);
    return scratchPairing;
  };
  const run = runner.run;
  runner.run = async (session, argv, env) => {
    if (argv.includes("test-without-building")) {
      const client = JSON.parse(env.TEST_RUNNER_ALFRED_PAIRING!);
      assert.ok(devices.delete(client.device.token));
    } else {
      assert.equal(devices.size, 0);
    }
    return run(session, argv, env);
  };
  await reviewIOS(runner, commit, { kind: "ui", group: "ChatUITests", pairing });
  assert.equal(devices.size, 0);
  const queue = ["simq", "run", "--device", "sim-1", "--", "xcodebuild"];
  const project = ["-project", "ios/Alfred.xcodeproj", "-scheme", "Alfred", "-destination", "id=sim-1", "-derivedDataPath", "ios/build"];
  assert.deepEqual(calls, [
    { session: "one", argv: ["xcodegen", "generate", "--spec", "ios/project.yml"], env: {} },
    { session: "one", argv: [...queue, "build-for-testing", ...project], env: {} },
    {
      session: "one",
      argv: [...queue, "test-without-building", ...project, "-only-testing:AlfredUITests/ChatUITests", "-collect-test-diagnostics", "never"],
      env: { TEST_RUNNER_ALFRED_PAIRING: JSON.stringify(scratchPairing) },
    },
  ]);
});

test("app tests need the approved queue device, package tests need neither a device nor pairing", async () => {
  const { runner, lease, calls } = syntheticRunner();
  lease.udid = "";
  await assert.rejects(reviewIOS(runner, commit, { kind: "app" }), /pending/);
  assert.deepEqual(calls, []);
  await reviewIOS(runner, commit, { kind: "package" });
  assert.deepEqual(calls, [{ session: "one", argv: ["swift", "test", "--package-path", "ios/AlfredKit"], env: {} }]);
  const app = syntheticRunner();
  await reviewIOS(app.runner, commit, { kind: "app" });
  const last = app.calls.at(-1);
  assert.ok(last);
  assert.deepEqual(last.argv.slice(0, 7), ["simq", "run", "--device", "sim-1", "--", "xcodebuild", "test-without-building"]);
  assert.ok(last.argv.includes("-only-testing:AlfredTests"));
  assert.deepEqual(last.env, {});
});

test("a UI review never passes a service configuration or a non-scratch pairing to the runner", async () => {
  for (const value of [undefined, { ...scratchPairing, workspace: "scratch" }, { ...scratchPairing, server: "https://example.test" }]) {
    const { runner, calls } = syntheticRunner();
    await assert.rejects(reviewIOS(runner, commit, {
      kind: "ui", group: "ChatUITests", pairing: async () => value,
    }), /pending/);
    assert.equal(calls.length, 2);
    for (const call of calls) assert.deepEqual(call.env, {});
  }
});

test("recheck the session after generation and while the service provides pairing", async () => {
  const { runner, lease, calls } = syntheticRunner();
  const run = runner.run;
  runner.run = async (...args) => {
    const status = await run(...args);
    lease.session = "replacement";
    return status;
  };
  await assert.rejects(reviewIOS(runner, commit, { kind: "app" }), /pending/);
  assert.equal(calls.length, 1);
  const ui = syntheticRunner();
  await assert.rejects(reviewIOS(ui.runner, commit, {
    kind: "ui",
    group: "ChatUITests",
    async pairing() {
      ui.lease.isolated = false;
      return scratchPairing;
    },
  }), /pending/);
  assert.equal(ui.calls.length, 2);
});

test("a failed build stops the review with its exit status, before pairing or tests", async () => {
  const ui = { kind: "ui", group: "ChatUITests", pairing: async () => assert.fail("build failed") } as const;
  for (const check of [{ kind: "contract" }, ui] as const) {
    const { runner, calls } = syntheticRunner();
    const run = runner.run;
    runner.run = async (session, argv, env) => {
      const status = await run(session, argv, env);
      return argv.includes("xcodebuild") ? 65 : status;
    };
    await assert.rejects(reviewIOS(runner, commit, check), /65/);
    assert.ok(calls.at(-1)?.argv.includes("xcodebuild"));
    assert.ok(!calls.some(({ argv }) => argv.includes("test-without-building")));
  }
});
