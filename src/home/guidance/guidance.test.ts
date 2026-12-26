import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { ModelPolicy, type Adapter, type Assignment, type Choice, type ModelRequest } from "../models/index.ts";
import { Guidance, type GuidanceAccess, type Selection } from "./index.ts";

const assignment: Assignment = { principal: "owner", bot: "alfred", conversation: "chat", role: "primary", turn: "one" };
const destination = { provider: "synthetic", model: "fixture" };
const baked = resolve(import.meta.dirname, "../../../plugin/skills");
const local = "workspace:deep-dive";
const skillFile = "skills/deep-dive/SKILL.md";
const body = "Compare notes in notes/a/example.md.";
const root = "Use metric.";

function skill(text = body, description = "Workspace research", name = "deep-dive") {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${text}`;
}

function project(ref: string, text: string) {
  return { kind: "project", ref, text } as const;
}

function touch(path: string) {
  return { assignment, path, completed: true, permitted: true };
}

function fixture(t: TestContext, disclose: Choice["disclose"] = ["project"]) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "guidance-")));
  const workspace = join(directory, "workspace");
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true });
  });
  function write(path: string, text: string | Buffer) {
    const file = join(workspace, path);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }
  write(skillFile, skill());
  write("ALFRED.md", root);
  const policy = new ModelPolicy(db, () => 0);
  function allow(target: Assignment, choice: Choice = { ...destination, disclose }) {
    const proposal = policy.propose(target, choice, 100);
    assert.equal(policy.ownerDecision(proposal, "accept"), true);
  }
  allow(assignment);
  const access: GuidanceAccess = {
    assignment, ...destination, active: true, authenticatedOwner: true, revision: 1, skills: [local], touches: [],
  };
  const options = { workspace, bakedSkills: baked, policy, current: () => access };
  const guidance = new Guidance(options);
  function select(name = local) {
    const item = guidance.list()?.find((entry) => entry.name === name);
    assert.ok(item);
    const selected = guidance.select(item);
    assert.ok(selected);
    access.selected = selected;
    return selected;
  }
  const calls: ModelRequest[] = [];
  const adapter: Adapter = {
    ...destination, capabilities: ["text"],
    async invoke(request) {
      calls.push(request);
      return { kind: "answer", text: "OK" };
    },
  };
  async function request(selection: Selection) {
    const facts = guidance.facts(selection);
    if (!facts) return;
    return policy.attempt(access.assignment, facts, adapter);
  }
  return { access, adapter, allow, calls, guidance, options, policy, request, select, workspace, write };
}

test("metadata comes only from the explicit namespaced subset and selection never mutates the workspace", async (t) => {
  const { access, calls, guidance, request, select, workspace, write } = fixture(t);
  write("../ALFRED.md", "Ancestor");
  write(".claude/skills/deep-dive/SKILL.md", skill("Ambient"));
  write("skills/deep-dive/skills/deep-dive/SKILL.md", skill("Nested"));
  write("skills/other/SKILL.md", skill("Other", "Other skill", "other"));
  write(".claude/settings.json", "{}");
  write("notes/a/ALFRED.md", "Not touched");
  function snapshot() {
    return fs.readdirSync(workspace, { recursive: true, encoding: "utf8" }).sort().map((path) => {
      const file = join(workspace, path);
      const stat = fs.lstatSync(file, { bigint: true });
      return [path, stat.ctimeNs, stat.isFile() && fs.readFileSync(file)];
    });
  }
  const before = snapshot();
  const names = ["compare-options", "deep-dive", "html-report"];
  access.skills = [...names.map((name) => "alfred:" + name), local];
  const metadata = names.map((name) => {
    const file = fs.readFileSync(join(baked, name, "SKILL.md"), "utf8");
    return { name: "alfred:" + name, description: file.split("\n")[2]!.slice("description: ".length) };
  });
  metadata.push({ name: local, description: "Workspace research" });
  assert.deepEqual(guidance.list(), metadata);
  for (const name of names) {
    const selected = select("alfred:" + name);
    assert.equal(selected.name, "alfred:" + name);
    const file = fs.readFileSync(join(baked, name, "SKILL.md"), "utf8");
    const instruction = file.slice(file.indexOf("\n---\n") + 5).trim();
    assert.deepEqual(guidance.facts(selected), [
      { ...destination, assignment, fact: project("rules:root", root) },
      { ...destination, assignment, fact: project(selected.name, instruction) },
    ]);
  }
  assert.equal(calls.length, 0);
  assert.equal((await request(select()))?.answer, "OK");
  assert.deepEqual(calls, [{ ...destination, facts: [project("rules:root", root), project(local, body)] }]);
  assert.deepEqual(snapshot(), before);
  access.skills = [];
  assert.deepEqual(guidance.list(), []);
});

test("only completed permitted touches of this assignment add ancestors once, in order", async (t) => {
  const { access, calls, request, select, write } = fixture(t);
  write("notes/ALFRED.md", "Notes");
  write("notes/a/ALFRED.md", "Section A");
  write("notes/a/example.md", "File contents stay private");
  write("notes/b/ALFRED.md", "Section B");
  write("other/ALFRED.md", "Unrelated");
  const denied = touch("other");
  access.touches = [
    { ...denied, permitted: false }, { ...denied, completed: false },
    { ...denied, assignment: { ...assignment, bot: "other" } },
  ];
  const old = select();
  access.touches.push(touch("notes/a/example.md"), touch("notes/a"));
  assert.equal(await request(old), undefined);
  const first = select();
  await request(first);
  access.touches.push(touch("notes/b"));
  await request(select());
  const common = [project("rules:root", root), project("rules:dir:notes", "Notes"), project("rules:dir:notes/a", "Section A")];
  assert.deepEqual(calls, [
    { ...destination, facts: [...common, project(local, body)] },
    { ...destination, facts: [...common, project("rules:dir:notes/b", "Section B"), project(local, body)] },
  ]);
});

test("each rule names its relative directory regardless of touch order or identical text", async (t) => {
  const { access, calls, request, select, workspace, write } = fixture(t);
  write(skillFile, skill("Compare."));
  write("root/ALFRED.md", root);
  write("notes/ALFRED.md", "Use Spanish.");
  write("notes/a/ALFRED.md", "Use French.");
  write("notes/b/ALFRED.md", "Use German.");
  for (const section of ["a", "b"]) {
    write("notes/" + section + "/draft/ALFRED.md", "Draft only.");
    write("notes/" + section + "/draft/private.txt", "Unrelated");
  }
  access.touches = [touch("notes/a/draft/private.txt"), touch("notes/b/draft/private.txt"), touch("root")];
  await request(select());
  const stale = select();
  access.touches.reverse();
  assert.equal(await request(stale), undefined);
  await request(select());
  const base = project("rules:root", root);
  const child = project("rules:dir:root", root);
  const notes = project("rules:dir:notes", "Use Spanish.");
  const a = [project("rules:dir:notes/a", "Use French."), project("rules:dir:notes/a/draft", "Draft only.")];
  const b = [project("rules:dir:notes/b", "Use German."), project("rules:dir:notes/b/draft", "Draft only.")];
  const instruction = project(local, "Compare.");
  assert.deepEqual(calls, [
    { ...destination, facts: [base, notes, ...a, ...b, child, instruction] },
    { ...destination, facts: [base, child, notes, ...b, ...a, instruction] },
  ]);
  assert.ok(!JSON.stringify(calls).includes(workspace));
  assert.ok(!JSON.stringify(calls).includes("private.txt"));
});

test("a 256-character rule reference reaches the adapter unchanged", async (t) => {
  const { access, calls, request, select, write } = fixture(t);
  const dir = "a".repeat(123) + "/" + "b".repeat(122);
  const ref = "rules:dir:" + dir;
  assert.equal(ref.length, 256);
  write(dir + "/ALFRED.md", "At the limit.");
  access.touches = [touch(dir)];
  await request(select());
  assert.deepEqual(calls, [{
    ...destination, facts: [project("rules:root", root), project(ref, "At the limit."), project(local, body)],
  }]);
});

for (const [label, path] of [
  ["an oversized", "a".repeat(123) + "/" + "b".repeat(123)],
  ["a sensitive", "notes/sk-" + "x".repeat(20) + "/draft"],
] as const) {
  test(`${label} directory reference blocks the whole selection`, async (t) => {
    const { access, calls, guidance, request, write } = fixture(t);
    write("notes/ALFRED.md", "Parent");
    write(path + "/ALFRED.md", "Child");
    access.touches = [touch("notes"), touch(path)];
    const selected = guidance.select(guidance.list()![0]!);
    if (selected) {
      access.selected = selected;
      await request(selected);
    }
    assert.equal(calls.length, 0);
    assert.equal(selected, undefined);
  });
}

test("a listing and a selected version cannot silently follow edits, replacement or deletion", async (t) => {
  const { access, calls, guidance, request, select, workspace, write } = fixture(t);
  const path = write("notes/ALFRED.md", "One");
  access.touches = [touch("notes")];
  const listed = guidance.list()![0]!;
  write(skillFile, skill("First"));
  assert.equal(guidance.select(listed), undefined);
  const old = select();
  const stamp = fs.statSync(path).mtime;
  write("notes/ALFRED.md", "Two");
  fs.utimesSync(path, stamp, stamp);
  assert.equal(await request(old), undefined);
  const changed = select();
  write(skillFile, skill("Third"));
  assert.equal(await request(changed), undefined);
  const replaced = select();
  fs.renameSync(path, path + ".old");
  write("notes/ALFRED.md", "Two");
  assert.equal(await request(replaced), undefined);
  const removed = select();
  fs.unlinkSync(path);
  assert.equal(await request(removed), undefined);
  const added = select();
  write("notes/ALFRED.md", "New");
  assert.equal(await request(added), undefined);
  assert.equal(calls.length, 0);
  await request(select());
  const missing = select();
  fs.unlinkSync(join(workspace, skillFile));
  assert.equal(await request(missing), undefined);
  assert.equal(guidance.list(), undefined);
  assert.deepEqual(calls, [{
    ...destination, facts: [project("rules:root", root), project("rules:dir:notes", "New"), project(local, "Third")],
  }]);
});

test("listing, selection, owner decision and destination must still match at disclosure", async (t) => {
  const { access, allow, calls, guidance, options, request, select } = fixture(t);
  const other = new Guidance(options);
  const item = guidance.list()![0]!;
  assert.equal(other.select(item), undefined);
  assert.equal(guidance.select({ ...item }), undefined);
  guidance.list();
  assert.equal(guidance.select(item), undefined);
  const selected = select();
  assert.equal(other.facts(selected), undefined);
  assert.equal(await request({ ...selected }), undefined);
  const replacement = select();
  assert.equal(await request(selected), undefined);
  access.selected = { ...replacement };
  assert.equal(await request(replacement), undefined);
  for (const change of [
    { principal: "two" }, { bot: "two" }, { turn: "two" }, { conversation: "two" }, { role: "specialist" as const },
  ]) {
    const target = { ...assignment, ...change };
    allow(target);
    const old = select();
    access.assignment = target;
    assert.equal(await request(old), undefined);
    if (target.role === "specialist") assert.equal(guidance.list(), undefined);
    access.assignment = assignment;
  }
  const original = { ...access };
  for (const change of [
    { active: false }, { authenticatedOwner: false }, { provider: "other" }, { model: "other" },
    { revision: 2 }, { selected: undefined }, { skills: ["alfred:deep-dive"] },
  ]) {
    const old = select();
    Object.assign(access, change);
    assert.equal(await request(old), undefined);
    Object.assign(access, original);
  }
  assert.equal(calls.length, 0);
  const once = select();
  await request(once);
  assert.equal(await request(once), undefined);
  assert.equal(calls.length, 1);
});

test("no implicit model choice or disclosure, and the actual adapter is checked by ModelPolicy", async (t) => {
  const denied = fixture(t, ["text"]);
  assert.equal(denied.guidance.list(), undefined);
  assert.equal(denied.calls.length, 0);
  const { access, adapter, calls, guidance, policy, request, select } = fixture(t);
  access.assignment = { ...assignment, turn: "unbound" };
  assert.equal(guidance.list(), undefined);
  assert.equal(policy.inspect(access.assignment), undefined);
  access.assignment = assignment;
  const selected = select();
  adapter.model = "other";
  const blocked = await request(selected);
  assert.equal(blocked?.status, "blocked");
  assert.equal(blocked.reason, "unavailable");
  assert.equal(guidance.list(), undefined);
  assert.equal(calls.length, 0);
});

for (const phase of ["list", "select", "facts"]) {
  test(`revocation while reading a source stops ${phase} before disclosure`, async (t) => {
    const { access, calls, guidance, request } = fixture(t);
    const item = guidance.list()![0]!;
    if (phase === "facts") access.selected = guidance.select(item);
    const close = fs.closeSync;
    t.mock.method(fs, "closeSync", (fd: number) => {
      close(fd);
      access.active = false;
    });
    if (phase === "list") assert.equal(guidance.list(), undefined);
    if (phase === "select") assert.equal(guidance.select(item), undefined);
    if (phase === "facts") {
      assert.ok(access.selected);
      assert.equal(await request(access.selected), undefined);
    }
    assert.equal(access.active, false);
    assert.equal(calls.length, 0);
  });
}

test("malformed metadata, invisible or dynamic content and ambiguous names fail closed", (t) => {
  const { access, calls, guidance, workspace, write } = fixture(t);
  for (const names of [
    [local, local], ["deep-dive"], ["other:deep-dive"], ["workspace:Deep-Dive"], ["workspace:deep--dive"],
    ["workspace:../deep-dive"], ["workspace:deep-dive/extra"], ["workspace:deep-dive\n"],
  ]) {
    access.skills = names;
    assert.equal(guidance.list(), undefined);
  }
  access.skills = [local];
  const marker = join(workspace, "unexpected");
  for (const file of [
    "No metadata", skill(" "), skill(body, ""), skill(body, "|"), skill(body, "Bad\u202e"), skill(body, "Other", "other"),
    skill(body, "A\nname: deep-dive"), skill(body, "A\nallowed-tools: Read"), skill(body, "A\nhooks: {}"),
    skill("!\x60touch " + marker + "\x60"), skill("\x60\x60\x60!\ntouch " + marker + "\n\x60\x60\x60"),
    skill("Use $ARGUMENTS"), skill("Run $(date)"), skill("Use ${CLAUDE_SKILL_DIR}"), skill("A\0B"), skill("A\u200bB"),
    Buffer.concat([Buffer.from(skill()), Buffer.from([0xff])]), skill("字".repeat(5462)), skill(body, "x".repeat(301)),
  ]) {
    write(skillFile, file);
    assert.equal(guidance.list(), undefined);
  }
  write(skillFile, skill());
  for (const text of ["A\u2028B", "A\u0000B", "!\x60date\x60", Buffer.from([0xff]), "规".repeat(2731)]) {
    write("ALFRED.md", text);
    assert.equal(guidance.select(guidance.list()![0]!), undefined);
  }
  assert.equal(fs.existsSync(marker), false);
  assert.equal(calls.length, 0);
});

test("a link at any source or touch component, a hard link or an irregular file invalidates the selection", async (t) => {
  const { access, calls, guidance, options, request, select, workspace, write } = fixture(t);
  write("notes/a/ALFRED.md", "Local");
  write("notes/a/file.md", "Example");
  access.touches = [touch("notes/a/file.md")];
  for (const relative of [
    "skills", "skills/deep-dive", skillFile, "ALFRED.md", "notes", "notes/a", "notes/a/file.md", "notes/a/ALFRED.md", "",
  ]) {
    const selected = select();
    const file = join(workspace, relative);
    fs.renameSync(file, file + ".real");
    fs.symlinkSync(file + ".real", file);
    assert.equal(await request(selected), undefined);
    const item = guidance.list()?.[0];
    if (item) assert.equal(guidance.select(item), undefined);
    fs.unlinkSync(file);
    fs.renameSync(file + ".real", file);
  }
  const alias = join(workspace, "baked");
  fs.symlinkSync(baked, alias);
  access.skills = ["alfred:deep-dive"];
  assert.equal(new Guidance({ ...options, bakedSkills: alias }).list(), undefined);
  access.skills = [local];
  const file = join(workspace, skillFile);
  fs.linkSync(file, file + ".alias");
  assert.equal(guidance.list(), undefined);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(guidance.list(), undefined);
  assert.equal(calls.length, 0);
});

test("a permitted touch still needs an existing unambiguous path inside the proper workspace", (t) => {
  const { access, guidance, workspace, write } = fixture(t);
  for (const path of [".GiT", ".trash", "bots/other", "notes", "notes\\a"]) write(path + "/ALFRED.md", "Private");
  for (const path of ["../workspace", workspace, ".GiT", ".trash", "bots/other", "notes/.", "notes//", "notes\\a", "missing"]) {
    access.touches = [touch(path)];
    assert.equal(guidance.select(guidance.list()![0]!), undefined);
  }
});

test("the complete metadata listing fits 16 entries and 8 KiB including names and punctuation", (t) => {
  const { access, guidance, write } = fixture(t);
  const names = Array.from({ length: 17 }, (_, i) => "skill-" + i);
  const entries = names.map((name) => ({ name: "workspace:" + name, description: "字".repeat(154) }));
  function populate() {
    access.skills = entries.map((entry) => entry.name);
    for (const [i, entry] of entries.entries()) {
      const name = names[i]!;
      write("skills/" + name + "/SKILL.md", skill("A", entry.description, name));
    }
  }
  entries.pop();
  const last = entries.at(-1)!;
  last.description += "x".repeat(8192 - Buffer.byteLength(JSON.stringify(entries)));
  populate();
  assert.deepEqual(guidance.list(), entries);
  last.description += "x";
  populate();
  assert.equal(guidance.list(), undefined);
  entries.push({ name: "workspace:skill-16", description: "X" });
  for (const entry of entries) entry.description = "A";
  populate();
  assert.equal(guidance.list(), undefined);
});

test("the complete selection fits 16 entries and 32 KiB including labels, without clipping required text", async (t) => {
  const { access, calls, guidance, request, select, write } = fixture(t);
  const maxRule = "r".repeat(8192);
  const maxBody = "s".repeat(16384);
  write(skillFile, skill(maxBody, "d".repeat(300)));
  write("ALFRED.md", maxRule);
  access.touches = [touch("notes")];
  const facts = [project("rules:root", maxRule), project("rules:dir:notes", ""), project(local, maxBody)];
  const bytes = Buffer.byteLength(JSON.stringify(facts.map((fact) => ({ ...destination, assignment, fact }))));
  const remaining = "b".repeat(32768 - bytes);
  write("notes/ALFRED.md", remaining);
  await request(select());
  assert.deepEqual(calls, [{ ...destination, facts: [facts[0], project("rules:dir:notes", remaining), facts[2]] }]);
  write("notes/ALFRED.md", remaining + "b");
  assert.equal(guidance.select(guidance.list()![0]!), undefined);
  write("notes2/ALFRED.md", remaining);
  access.touches = [touch("notes2")];
  assert.equal(guidance.select(guidance.list()![0]!), undefined);
  write(skillFile, skill());
  const parts: string[] = [];
  for (let i = 1; i <= 15; i++) {
    parts.push("p");
    const path = parts.join("/");
    write(path + "/ALFRED.md", "Level " + i);
    access.touches = [touch(path)];
    if (i === 14) await request(select());
  }
  assert.equal(calls[1]?.facts.length, 16);
  assert.equal(guidance.select(guidance.list()![0]!), undefined);
  assert.equal(calls.length, 2);
});
