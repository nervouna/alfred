import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const packages = ["@earendil-works/chord", "@earendil-works/pi-ai", "@earendil-works/pi-durable", "marked", "zod"];
const excluded = /(^|\/)node_modules\/(?:@anthropic-ai\/claude-agent-sdk(?:-[^/]+)?|(?:chord|pi-ai|pi-durable|pi-schema)-1-7|typescript)(?:\/|$)/;

export function manifest(source, original) {
  const { name, version, type, license, engines } = source;
  const dependencies = {};
  for (const key of packages) {
    const pin = source.dependencies[key] ?? source.devDependencies[key];
    assert.match(pin, /^\d+\.\d+\.\d+$/);
    assert.equal(original.packages["node_modules/" + key].version, pin);
    dependencies[key] = pin;
  }
  return { name, version, type, license, private: true, engines, dependencies };
}

export function checkLock(original, selected, expected) {
  assert.equal(selected.lockfileVersion, 3);
  assert.deepEqual(selected.packages[""].dependencies, expected.dependencies);
  assert.equal(selected.packages[""].devDependencies, undefined);
  for (const [key, pin] of Object.entries(expected.dependencies)) {
    assert.equal(selected.packages["node_modules/" + key].version, pin);
  }
  for (const [location, row] of Object.entries(selected.packages)) {
    if (!location) continue;
    assert.doesNotMatch(location, excluded);
    const approved = original.packages[location];
    assert.ok(approved && !row.dev && !row.link, location);
    assert.match(row.integrity, /^sha512-/);
    assert.match(row.resolved, /^https:\/\/registry\.npmjs\.org\//);
    assert.equal(row.version, approved.version, location);
    assert.equal(row.integrity, approved.integrity, location);
    assert.equal(row.resolved, approved.resolved, location);
  }
}

function git(args, input) {
  return execFileSync("git", args, { cwd: root, input, encoding: "utf8" });
}

function runtimeFile(file) {
  if (file.startsWith("plugin/")) return true;
  if (file === "src/cli.ts" || file === "src/home/pi/legacy.ts") return false;
  if (!file.endsWith(".ts") || file.includes("/fixtures/")) return false;
  return !/[./-](test|check|fixtures?|interrupt|fake|scratch|crash|restart)\.ts$/.test(file);
}

function copySource(target) {
  const index = git(["ls-files", "--stage", "-z", "--", "src", "plugin"]);
  const paths = [];
  for (const item of index.split("\0")) {
    if (!item) continue;
    const end = item.indexOf("\t");
    assert.match(item.slice(0, end), /^100(?:644|755) [a-f0-9]+ 0$/);
    const file = item.slice(end + 1);
    if (runtimeFile(file)) paths.push(file);
  }
  assert.ok(paths.includes("src/home/cutover/main.ts"));
  assert.ok(paths.includes("plugin/.claude-plugin/plugin.json"));
  git(["checkout-index", "--prefix=" + target + sep, "-z", "--stdin"], paths.join("\0") + "\0");
}

function build(target) {
  assert.ok(isAbsolute(target) && resolve(target) === target);
  assert.equal(realpathSync(dirname(target)), dirname(target));
  const cache = process.env.npm_config_cache;
  assert.ok(cache && isAbsolute(cache));
  const source = JSON.parse(git(["show", ":package.json"]));
  const pinned = git(["show", ":package-lock.json"]);
  const original = JSON.parse(pinned);
  const selected = manifest(source, original);
  mkdirSync(target, { mode: 0o700 });
  assert.equal(realpathSync(target), target);
  const packageFile = join(target, "package.json");
  const lockFile = join(target, "package-lock.json");
  writeFileSync(packageFile, JSON.stringify(selected, null, 2) + "\n", { flag: "wx" });
  writeFileSync(lockFile, pinned, { flag: "wx" });
  const bin = dirname(process.execPath);
  const env = { PATH: bin + ":/usr/bin:/bin", HOME: target, npm_config_cache: cache };
  function npm(...args) {
    execFileSync(join(bin, "npm"), [...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: target, env, stdio: ["ignore", "ignore", "inherit"],
    });
  }
  npm("install", "--package-lock-only");
  const lock = readFileSync(lockFile, "utf8");
  const resolved = JSON.parse(lock);
  checkLock(original, resolved, selected);
  npm("ci", "--omit=dev");
  npm("ls", "--omit=dev", "--all");
  assert.equal(readFileSync(lockFile, "utf8"), lock);
  assert.deepEqual(JSON.parse(readFileSync(packageFile, "utf8")), selected);
  copySource(target);
  console.log("Verified locked production packages", Object.keys(resolved.packages).length - 1);
}

if (import.meta.filename === process.argv[1]) {
  assert.equal(process.argv.length, 3);
  build(process.argv[2]);
}
