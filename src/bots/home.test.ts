// A bot's home is made only inside the workspace: a link that leads out of it is refused before anything is created.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-bot-home-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { ensureBotHome } = await import("./home.ts");

let cases = 0;
/** A workspace and a folder outside it, both of a test's own. */
function places() {
  const base = path.join(tmp, `case-${cases++}`);
  const workspace = path.join(base, "workspace");
  const outside = path.join(base, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  return { workspace, outside };
}

test("the home and its folders are made inside the workspace, and only a new home counts as created", () => {
  const { workspace } = places();
  assert.equal(ensureBotHome(workspace, "tax"), true);
  for (const dir of ["inbox", "reports", "notes"]) assert.ok(fs.statSync(path.join(workspace, "bots", "tax", dir)).isDirectory());
  assert.equal(ensureBotHome(workspace, "tax"), false);
});

test("a bots/<id> link that points outside the workspace is refused, and nothing is created at its target", () => {
  const { workspace, outside } = places();
  fs.mkdirSync(path.join(workspace, "bots"));
  fs.symlinkSync(outside, path.join(workspace, "bots", "tax"));
  assert.throws(() => ensureBotHome(workspace, "tax"), /outside the workspace/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a bots link that points outside the workspace is refused, and nothing is created at its target", () => {
  const { workspace, outside } = places();
  fs.symlinkSync(outside, path.join(workspace, "bots"));
  assert.throws(() => ensureBotHome(workspace, "tax"), /outside the workspace/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("a link to a folder of the home that points outside is refused before any folder is made", () => {
  const { workspace, outside } = places();
  fs.mkdirSync(path.join(workspace, "bots", "tax"), { recursive: true });
  fs.symlinkSync(outside, path.join(workspace, "bots", "tax", "reports"));
  assert.throws(() => ensureBotHome(workspace, "tax"), /outside the workspace/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.existsSync(path.join(workspace, "bots", "tax", "inbox")), false, "the folders before it are not made either");
});

test("a dangling link that points outside the workspace is refused, and nothing is created through it", () => {
  const { workspace, outside } = places();
  fs.mkdirSync(path.join(workspace, "bots"));
  fs.symlinkSync(path.join(outside, "nowhere"), path.join(workspace, "bots", "tax"));
  assert.throws(() => ensureBotHome(workspace, "tax"), /outside the workspace/);
  assert.equal(fs.existsSync(path.join(outside, "nowhere")), false);
});

test("a home whose reports is a regular file cannot be made", () => {
  const { workspace } = places();
  fs.mkdirSync(path.join(workspace, "bots", "tax"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "bots", "tax", "reports"), "not a folder");
  assert.throws(() => ensureBotHome(workspace, "tax"));
});
