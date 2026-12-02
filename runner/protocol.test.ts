import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parseBatch, parseDown } from "./protocol.ts";

const FIXTURES = new URL("../fixtures/runner/", import.meta.url);

function names(dir: string): string[] {
  return fs.readdirSync(new URL(`${dir}/`, FIXTURES)).filter((n) => n.endsWith(".json"));
}

function read(dir: string, name: string): unknown {
  return JSON.parse(fs.readFileSync(new URL(`${dir}/${name}`, FIXTURES), "utf8"));
}

test("every down fixture is accepted as the message its file names", () => {
  const kinds = new Set<string>();
  for (const name of names("down")) {
    const parsed = parseDown(read("down", name));
    assert.ok(parsed.ok, `${name}: ${parsed.ok ? "" : parsed.error}`);
    assert.equal(parsed.value.type, name.split(/[-.]/)[0], name);
    kinds.add(parsed.value.type);
  }
  assert.deepEqual([...kinds].sort(), ["cancel", "exec", "hello", "ping"]);
});

test("every up fixture is accepted as a batch", () => {
  const files = names("up");
  assert.ok(files.length >= 8);
  for (const name of files) {
    const parsed = parseBatch(read("up", name));
    assert.ok(parsed.ok, `${name}: ${parsed.ok ? "" : parsed.error}`);
  }
});

test("every invalid fixture is refused by the parser of the direction its name starts with", () => {
  const files = names("invalid");
  assert.ok(files.length >= 20);
  for (const name of files) {
    const json = read("invalid", name);
    if (name.startsWith("down-")) assert.equal(parseDown(json).ok, false, name);
    else if (name.startsWith("up-")) assert.equal(parseBatch(json).ok, false, name);
    else assert.fail(`${name} does not start with down- or up-`);
  }
});

test("an exec needs a profile of observe or operate, and keeps the one it has", () => {
  for (const [name, profile] of [["exec.json", "observe"], ["exec-with-cwd.json", "operate"]] as const) {
    const parsed = parseDown(read("down", name));
    assert.ok(parsed.ok && parsed.value.type === "exec" && parsed.value.profile === profile, name);
  }
  for (const name of ["down-exec-missing-profile.json", "down-exec-profile-unknown.json", "down-exec-profile-none.json"]) {
    const parsed = parseDown(read("invalid", name));
    assert.ok(!parsed.ok && /profile/.test(parsed.error), name);
  }
});

test("an exec with a cwd keeps it, and a batch of 1001 events is refused", () => {
  const parsed = parseDown(read("down", "exec-with-cwd.json"));
  assert.ok(parsed.ok && parsed.value.type === "exec" && parsed.value.cwd === "/home/me/project");
  const events = Array.from({ length: 1001 }, () => ({ type: "report", jobIds: [] }));
  assert.equal(parseBatch({ bootId: "b-1", seq: 1, events }).ok, false);
  assert.equal(parseBatch({ bootId: "b-1", seq: 1, events: events.slice(0, 1000) }).ok, true);
});

test("an exec carries an optional stdin of at most 1 MiB decoded, and a timeout of at most 6 hours", () => {
  const exec = { type: "exec", jobId: "j-1", profile: "operate", argv: ["cat"], timeoutMs: 1000, outputCapBytes: 1024 };
  const withStdin = parseDown(read("down", "exec-with-stdin.json"));
  assert.ok(withStdin.ok && withStdin.value.type === "exec" && Buffer.from(withStdin.value.stdin ?? "", "base64").toString() === "hello, notes\n");
  const long = parseDown(read("down", "exec-long.json"));
  assert.ok(long.ok && long.value.type === "exec" && long.value.timeoutMs === 6 * 60 * 60 * 1000);
  assert.equal(parseDown(exec).ok, true, "stdin is optional");
  assert.equal(parseDown({ ...exec, stdin: "" }).ok, true, "an empty stdin is a closed pipe");
  assert.equal(parseDown({ ...exec, stdin: Buffer.alloc(1024 * 1024).toString("base64") }).ok, true);
  assert.equal(parseDown({ ...exec, stdin: Buffer.alloc(1024 * 1024 + 1).toString("base64") }).ok, false);
  assert.equal(parseDown({ ...exec, stdin: Buffer.alloc(3 * 1024 * 1024).toString("base64") }).ok, false);
  for (const bad of ["not base64!", "abc", "ab=c", "a b c d", 12, null]) assert.equal(parseDown({ ...exec, stdin: bad }).ok, false, String(bad));
  assert.equal(parseDown({ ...exec, timeoutMs: 6 * 60 * 60 * 1000 }).ok, true);
  assert.equal(parseDown({ ...exec, timeoutMs: 6 * 60 * 60 * 1000 + 1 }).ok, false);
  const over = parseDown(read("invalid", "down-exec-stdin-over-cap.json"));
  assert.ok(!over.ok && /stdin/.test(over.error));
});

// --- The runner's imports ------------------------------------------------------------

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(file);
    return entry.name.endsWith(".ts") ? [file] : [];
  });
}

test("nothing in runner/ imports anything but node: modules and runner/ itself", () => {
  const root = path.dirname(new URL(import.meta.url).pathname);
  const files = sources(root);
  assert.ok(files.length >= 8);
  // Static imports, re-exports, dynamic import() and require().
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(pattern)) {
      const spec = match[1] as string;
      if (spec.startsWith("node:")) continue;
      assert.ok(spec.startsWith("./") || spec.startsWith("../"), `${path.relative(root, file)} imports ${spec}`);
      const target = path.resolve(path.dirname(file), spec);
      assert.ok(target === root || target.startsWith(root + path.sep), `${path.relative(root, file)} imports ${spec}, outside runner/`);
    }
  }
});
