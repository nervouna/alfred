import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { checkLock, manifest } from "./package.mjs";

const source = resolve(import.meta.dirname, "../..");
const original = JSON.parse(readFileSync(join(source, "package-lock.json"), "utf8"));
const project = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
const expected = manifest(project, original);

test("only pinned Home dependencies can enter the production manifest", () => {
  assert.deepEqual(Object.keys(expected.dependencies), [
    "@earendil-works/chord", "@earendil-works/pi-ai", "@earendil-works/pi-durable", "marked", "zod",
  ]);
  assert.equal(expected.scripts, undefined);
  assert.equal(expected.devDependencies, undefined);
  for (const changed of ["^1.12.0", "1.7.0", undefined]) {
    const other = structuredClone(project);
    other.devDependencies["@earendil-works/pi-ai"] = changed;
    assert.throws(() => manifest(other, original));
  }
});

test("the selected lock requires approved paths, versions, URLs and integrity for transitive dependencies", () => {
  const key = "node_modules/@earendil-works/pi-schema";
  const selected = { lockfileVersion: 3, packages: { "": expected } };
  for (const name of [...Object.keys(expected.dependencies), "@earendil-works/pi-schema"]) {
    const path = "node_modules/" + name;
    selected.packages[path] = { ...original.packages[path], dev: false };
  }
  checkLock(original, selected, expected);
  for (const change of [{ version: "1.7.0" }, { resolved: "https://registry.npmjs.org/unselected" },
    { integrity: "sha512-wrong" }, { link: true }, { dev: true }]) {
    const other = structuredClone(selected);
    Object.assign(other.packages[key], change);
    assert.throws(() => checkLock(original, other, expected));
  }
  for (const name of ["typescript", "pi-ai-1-7", "@anthropic-ai/claude-agent-sdk", "missing"]) {
    const other = structuredClone(selected);
    const path = "node_modules/" + name;
    other.packages[path] = { ...original.packages[path], dev: false };
    assert.throws(() => checkLock(original, other, expected));
  }
});

test("an offline installation uses only the isolated index and imports without a parent installation", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "home-package-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const target = join(root, "installation");
  function write(file, content) {
    const path = join(repo, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  const file = "src/home/cutover/main.ts";
  const entry = [
    'import "@earendil-works/chord/context";',
    'import "@earendil-works/pi-ai";',
    'import "@earendil-works/pi-durable";',
    'import "marked";',
    'import "zod";',
  ].join("\n");
  write(file, entry);
  write("src/home/cutover/snapshot.ts", "export {};");
  write("src/home/cutover/reconcile.ts", "export {};");
  const excluded = [
    "src/cli.ts", "src/home/pi/legacy.ts", "src/home/cutover/main.test.ts",
    "src/home/cutover/fixtures/example.ts", "src/home/cutover/fixture.ts", "src/home/turn/image.check.ts",
  ];
  for (const path of excluded) write(path, "throw new Error();");
  write("plugin/.claude-plugin/plugin.json", "{}");
  write("package.json", JSON.stringify(project));
  write("package-lock.json", JSON.stringify(original));
  mkdirSync(join(repo, "deploy/home"), { recursive: true });
  copyFileSync(join(import.meta.dirname, "package.mjs"), join(repo, "deploy/home/package.mjs"));
  const run = { cwd: repo, stdio: "pipe" };
  execFileSync("git", ["init", "-q"], run);
  execFileSync("git", ["add", "-f", "."], run);
  write(file, "throw new Error();");
  write("src/home/cutover/untracked.ts", "throw new Error();");
  const build = () => execFileSync(process.execPath, ["deploy/home/package.mjs", target], run);
  build();
  assert.throws(build);
  assert.equal(readFileSync(join(target, file), "utf8"), entry);
  for (const path of [...excluded, "src/home/cutover/untracked.ts", "node_modules/typescript",
    "node_modules/pi-ai-1-7", "node_modules/@anthropic-ai/claude-agent-sdk"]) {
    assert.equal(existsSync(join(target, path)), false, path);
  }
  const check = () => execFileSync(process.execPath, [join(import.meta.dirname, "check.mjs"), target], run);
  check();
  writeFileSync(join(root, "external.mjs"), "");
  writeFileSync(join(target, file), 'import "../../../../external.mjs";');
  assert.throws(check, /External runtime import/);
});
