import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const update = join(import.meta.dirname, "../deploy/update.sh");
const inspect = "--user show alfred.service --property=LoadState --value";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "alfred-quadlet-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const units = join(home, ".config/containers/systemd");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "alfred.container"), "fixture");
  const calls = join(home, "calls");

  function tool(name: string, body: string) {
    const script = `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
${body}
`;
    writeFileSync(join(home, name), script, { mode: 0o700 });
  }

  tool("systemctl", `if [ "$*" = "${inspect}" ]; then
  echo "$LOAD_STATE"
  exit "$SHOW_EXIT"
fi`);
  tool("git", "exit 91");
  tool("podman", 'echo false');
  tool("journalctl", 'echo "Alfred running"');

  return function run(args: string[], state: string, exit = 0) {
    writeFileSync(calls, "");
    const result = spawnSync("/bin/bash", [update, ...args], {
      cwd: home,
      encoding: "utf8",
      timeout: 5000,
      env: { HOME: home, PATH: home + ":/usr/bin:/bin", LOAD_STATE: state, SHOW_EXIT: String(exit) },
    });
    assert.ifError(result.error);
    return { ...result, calls: readFileSync(calls, "utf8").trim().split("\n") };
  };
}

test("a masked container cannot update, restart or roll back even with force", t => {
  const run = fixture(t);
  for (const mode of [[], ["--restart"], ["--rollback"]]) {
    for (const flags of [[], ["--force", "--install-quadlet"]]) {
      const result = run([...mode, ...flags], "masked");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /masked/);
      assert.deepEqual(result.calls, ["systemctl " + inspect]);
    }
  }
});

test("unavailable or incomplete unit status prevents container changes", t => {
  const run = fixture(t);
  for (const state of ["not-found", "error", "bad-setting", "stub", "merged", ""]) {
    const result = run(["--restart"], state);
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, ["systemctl " + inspect]);
  }
  const failed = run(["--rollback"], "loaded", 1);
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.calls, ["systemctl " + inspect]);
});

test("stopping is still possible and a loaded container can still restart", t => {
  const run = fixture(t);
  const stop = run(["--stop"], "masked");
  assert.equal(stop.status, 0, stop.stderr);
  assert.deepEqual(stop.calls.filter(line => line.startsWith("systemctl ")), ["systemctl --user stop alfred"]);
  const restart = run(["--restart"], "loaded");
  assert.equal(restart.status, 0, restart.stderr);
  assert.equal(restart.calls[0], "systemctl " + inspect);
  assert.ok(restart.calls.includes("systemctl --user restart alfred"));
});
