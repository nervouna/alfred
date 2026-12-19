// Rules about the repository's own code that a change could break without any other test noticing.
// Each failure message says what to do instead.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.join(import.meta.dirname, "..");

/** Tracked files matching git pathspecs (a `*` crosses directories). */
function tracked(...pathspecs: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", ...pathspecs], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
}

const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("every module that calls the SDK's query passes env: agentEnv(), for the run's provider or the instance's", () => {
  const importsQuery = /import\s*\{[^}]*\bquery\b[^}]*\}\s*from\s*"@anthropic-ai\/claude-agent-sdk"/;
  const callers = tracked("src/*.ts").filter((file) => !file.endsWith(".test.ts") && importsQuery.test(read(file)));
  assert.ok(callers.length >= 4, `found only ${callers.join(", ")}`);
  for (const file of callers) {
    assert.match(
      read(file),
      // agentEnv(provider) for a run whose profile is resolved apart (#603), agentEnv() for the instance's.
      /\benv: agentEnv\((provider)?\)/,
      `${file} calls query without env: agentEnv(). Without it the SDK hands the Claude Code subprocess this process's environment, ` +
        "and a CLAUDE_CODE_ENTRYPOINT inherited from a Claude Code session makes the API refuse the key.",
    );
  }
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

test("orchestration requires Codex review", () => {
  assert.equal(JSON.parse(read(".orchestrate.json")).codexReview, true);
});
