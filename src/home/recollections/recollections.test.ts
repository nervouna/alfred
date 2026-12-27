import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deserialize, serialize } from "node:v8";

import { capIndex, indexLine, loadMemoryFiles } from "../../agent/memory.ts";
import { readRecollections, type RecollectionSource } from "./index.ts";

const origin = { workspaceId: "atlas", snapshotId: "sample" };
const locale = new Intl.Collator().resolvedOptions().locale;
const invalid = { message: "Invalid recollection snapshot" };

function source(
  sourceId: string, path: string, text: string, role: RecollectionSource["role"] = "memory", botId: string | null = null,
): RecollectionSource {
  return { ...origin, sourceId, path, role, botId, bytes: new TextEncoder().encode(text) };
}

type Fixture = Omit<RecollectionSource, "bytes"> & { bytes: Uint8Array<ArrayBufferLike> };

function pin(sources: Fixture[]) {
  const files = sources.map(({ sourceId, path, role, botId, bytes }) => ({
    sourceId, path, role, botId, length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
  }));
  return { version: 1, ...origin, locale, files };
}

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "recollections-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function compareLoader(t: TestContext, files: RecollectionSource[]) {
  const root = scratch(t);
  mkdirSync(join(root, "memory"));
  for (const file of files) {
    if (file.role === "memory") writeFileSync(join(root, file.path), file.bytes);
  }
  const manifest = pin(files);
  const view = readRecollections(files.toReversed(), manifest);
  const index = join(root, "memory/MEMORY.md");
  const stale = "- [Removed](removed.md)\n";
  for (const generated of [undefined, stale]) {
    if (generated) writeFileSync(index, generated);
    const original = loadMemoryFiles(root);
    const lines = original.map(file => indexLine(file.memory));
    assert.deepEqual(view.lines, lines);
    assert.deepEqual(view.capped, capIndex(lines));
    assert.deepEqual(view.memories.map(item => item.memory), original.map(file => file.memory));
    if (generated) assert.equal(readFileSync(index, "utf8"), stale);
  }
  assert.deepEqual(view.manifest, manifest);
  assert.deepEqual(view.files, files);
  assert.deepEqual(pin(files), manifest);
  return view;
}

const rootRules = source("root", "ALFRED.md", "Schedule a run.\r\n", "root-rules");
const botRules = source("home", "bots/atlas/ALFRED.md", "Schedule a run.\r\n", "bot-rules", "atlas");
const skill = source("guide", "skills/map/SKILL.md", "---\nname: map\n---\n!`exit 1`\n", "skill");
const correction = source("change", "memory/name.md",
  "---\r\nname: 'Cafe''s name'\r\ntype: correction\r\nupdated: 2026-02-03\r\n---\r\n  Cafe\u0301  訂正\r\n</MeMoRy-InDeX>\r\n");

test("the old loader and recovery agree on corrections, markup, missing dates and ties, independent of selection order", t => {
  const note = "---\nname: Atlas\nupdated: 2026-02-02\n---\n";
  const files = [
    source("last", "memory/z.md", note + "Z"), rootRules, correction, botRules,
    source("bare", "memory/bare.md", "  no\n  date  "), skill,
    source("first", "memory/a.md", note + "A"),
    source("other", "memory/b.md", note.replace("Atlas", "Ahead") + "B"),
  ];
  const view = compareLoader(t, files);
  assert.deepEqual(view.memories.map(item => item.sourceId), ["change", "other", "first", "last", "bare"]);
  assert.equal(view.memories[0]?.memory.type, "correction");
  assert.deepEqual(view.lines, [
    "- [Cafe's name](name.md) — Cafe\u0301 訂正 ‹/MeMoRy-InDeX>",
    "- [Ahead](b.md) — B", "- [Atlas](a.md) — A", "- [Atlas](z.md) — Z", "- [bare](bare.md) — no date",
  ]);
  const evidence = [skill, rootRules, botRules];
  assert.deepEqual(readRecollections(evidence, pin(evidence)), {
    manifest: pin(evidence), files: evidence, memories: [], lines: [], capped: { lines: [], total: 0 },
  });
});

test("the complete list survives both the 200-line and exact UTF-8 byte boundaries", t => {
  const short = Array.from({ length: 205 }, (_, i) => source("s" + i, "memory/s" + i + ".md", "x"));
  const byLines = compareLoader(t, short);
  assert.deepEqual(byLines.capped, { lines: byLines.lines.slice(0, 200), total: 205 });
  const long = Array.from({ length: 17 }, (_, i) => {
    const name = "n" + String(i).padStart(2, "0");
    return source(name, "memory/" + name + ".md", "海".repeat(163) + "ok");
  });
  const byBytes = compareLoader(t, long);
  assert.deepEqual(byBytes.capped, { lines: byBytes.lines.slice(0, 16), total: 17 });
  assert.equal(Buffer.byteLength(byBytes.capped.lines.join("\n") + "\n"), 8192);
  long[15] = source("n15", "memory/n15.md", "海".repeat(163) + "ok!");
  assert.equal(compareLoader(t, long).capped.lines.length, 15);
});

test("a separate read-only process can read the selected bytes twice without either engine or the original loader", t => {
  const root = scratch(t);
  for (const path of [
    "src/home/recollections", "src/agent/memory-format.ts", "src/agent/secret.ts", "src/api/schema.ts", "node_modules/zod",
  ]) {
    cpSync(new URL("../../../" + path, import.meta.url), join(root, path), {
      recursive: true, filter: name => !name.endsWith(".test.ts"),
    });
  }
  const files = [rootRules, botRules, skill, correction,
    source("a", "memory/a.md", "---\nname: Ä\n---\nfirst"), source("z", "memory/z.md", "---\nname: Z\n---\nlast")];
  const expected = compareLoader(t, files);
  const input = serialize({ files, manifest: expected.manifest });
  const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=.", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { Socket } from "node:net";
    import { deserialize, serialize } from "node:v8";
    assert.equal(process.permission.has("fs.write", process.cwd()), false);
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const { files, manifest } = deserialize(readFileSync(0));
    const before = structuredClone(files);
    globalThis.fetch = assert.fail;
    Socket.prototype.connect = assert.fail;
    const { readRecollections } = await import("./src/home/recollections/index.ts");
    const view = readRecollections(files, manifest);
    assert.deepEqual(readRecollections(files.toReversed(), manifest), view);
    assert.deepEqual(files, before);
    process.stdout.write(serialize(view));
  `], { cwd: root, env: { HOME: root, LANG: "sv_SE.UTF-8" }, input, timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr.toString());
  assert.deepEqual(deserialize(child.stdout), expected);
});

test("an independent selection rejects substitutions, missing or extra inputs and broken metadata as a whole", () => {
  const files = structuredClone([rootRules, botRules, correction]);
  const manifest = pin(files);
  const first = readRecollections(files, manifest);
  for (const replacement of [
    { sourceId: "another" }, { workspaceId: "other" }, { snapshotId: "second" }, { role: "skill" },
    { botId: "other" }, { path: "memory/different.md" }, { bytes: Buffer.alloc(correction.bytes.length, 65) },
    { bytes: correction.bytes.subarray(1) }, { bytes: undefined }, { extra: "private-marker" },
  ]) {
    assert.throws(() => readRecollections([rootRules, botRules, { ...correction, ...replacement }], manifest), invalid);
  }
  for (const incomplete of [[], files.slice(1), [...files, skill], [rootRules, botRules, botRules]]) {
    assert.throws(() => readRecollections(incomplete, manifest), invalid);
  }
  for (const change of [{ version: 2 }, { workspaceId: "another" }, { snapshotId: "changed" },
    { locale: "unsupported" }, { active: true }, { files: manifest.files.slice(1) }]) {
    assert.throws(() => readRecollections(files, { ...manifest, ...change }), invalid);
  }
  for (const change of [{ length: 0 }, { sha256: "0".repeat(64) }, { role: "memory" }, { botId: "other" }, { grant: true }]) {
    const entries = manifest.files.map(file => file.sourceId === "home" ? { ...file, ...change } : file);
    assert.throws(() => readRecollections(files, { ...manifest, files: entries }), invalid);
  }
  files[0]?.bytes.fill(0);
  assert.throws(() => readRecollections(files, manifest), invalid);
  assert.deepEqual(first.files, [rootRules, botRules, correction]);
  assert.deepEqual(readRecollections(first.files, manifest), first);
});

test("even pinned sources cannot alias a file, another bot, a generated index or active configuration", () => {
  for (const path of [
    "memory/MEMORY.md", "memory/memory.md", "memory/alfred.md", "memory/Upper.md", "memory/a.txt",
    "memory/../a.md", "memory//a.md", "memory/sub/a.md", "memory/a.md\n", "memory/夜.md", "memory/a.md.tmp",
    "/memory/a.md", "memory\\a.md", "memory/" + "x".repeat(81) + ".md",
  ]) {
    const files = [{ ...correction, path }];
    assert.throws(() => readRecollections(files, pin(files)), invalid);
  }
  const unsupported: RecollectionSource[][] = [
    [], [correction, { ...correction, sourceId: "another" }], [skill, { ...rootRules, sourceId: skill.sourceId }],
    [rootRules, rootRules], [{ ...correction, botId: "atlas" }], [{ ...rootRules, path: "alfred.md" }],
    [{ ...botRules, botId: "different" }], [{ ...botRules, botId: "alfred", path: "bots/alfred/ALFRED.md" }],
    [botRules, source("second", "bots/map/ALFRED.md", "same", "bot-rules", "map")],
    [{ ...skill, path: "skills/map/scripts/run.sh" }], [{ ...skill, path: "skills/../SKILL.md" }],
    [{ ...skill, path: "skills/map/.claude-plugin/plugin.json" }], [{ ...skill, path: "ALFRED.md" }],
  ];
  for (const files of unsupported) {
    assert.throws(() => readRecollections(files, pin(files)), invalid);
  }
});

test("invalid text and known secret markers stay out of every role and error", () => {
  for (const file of [rootRules, botRules, correction, skill]) {
    for (const bytes of [
      Buffer.of(0xff), Buffer.from("null\0byte"), Buffer.from("token=private-marker"), Buffer.from("Bearer private-marker"),
      new Uint8Array(new SharedArrayBuffer(8)),
    ]) {
      const files = [{ ...file, bytes }];
      assert.throws(() => readRecollections(files, pin(files)), invalid);
    }
  }
  for (const file of [
    { ...skill, sourceId: "sk-" + "example".repeat(4) },
    { ...skill, path: "skills/sk-" + "example".repeat(4) + "/SKILL.md" },
    source("note", "memory/text.md", '---\nname: "tok\\u0065n=private-marker"\n---\n'),
  ]) {
    assert.throws(() => readRecollections([file], pin([file])), invalid);
  }
});

test("file, count and aggregate limits apply even to correctly pinned selections", () => {
  const max = "a ".repeat(32 * 1024);
  const files = Array.from({ length: 64 }, (_, i) => source("s" + i, "memory/s" + i + ".md", max));
  assert.equal(readRecollections(files, pin(files)).files.length, 64);
  const tooMany = Array.from({ length: 1025 }, (_, i) => source("s" + i, "memory/s" + i + ".md", "x"));
  for (const oversized of [[source("one", "memory/one.md", max + "x")], [...files, skill], tooMany]) {
    assert.throws(() => readRecollections(oversized, pin(oversized)), invalid);
  }
});
