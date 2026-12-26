import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { ContinuityStore, type ContinuityScope, type ContinuitySource } from "./store.ts";

const scope = { principalId: "alex", conversationId: "fieldwork", projectId: "atlas", botId: "alfred" };
const at = "2026-01-16T12:00:00Z";
const terms = "  Check the cafe\u0301 names.\r\n请保留原文。\n";
const invalid = { message: "Invalid continuity record" };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "continuity-"));
  const file = join(dir, "core.sqlite");
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true });
  });
  function open() {
    const db = new DatabaseSync(file);
    connections.push(db);
    return { db, store: new ContinuityStore(db) };
  }
  return { first: open(), second: open(), open };
}

function source(id: string, actor: ContinuitySource["actor"], via: ContinuitySource["via"] = "message", project = scope): ContinuitySource {
  const ids = { owner: project.principalId, assistant: project.botId, core: "core" };
  return { id, actor, actorId: ids[actor], via, at, portable: true };
}

function propose(store: ContinuityStore, id = "v1", text = terms, previousId: string | null = null) {
  store.record(scope, source(id, "assistant"), { kind: "proposal", text, agreementId: "names", previousId });
}

function assent(store: ContinuityStore, actor: "owner" | "assistant", proposalId = "v1", text = terms) {
  store.record(scope, source(proposalId + "-" + actor, actor, "assent"), {
    kind: "assent", proposalId, terms: text, text: "I accept.",
  });
}

test("only both parties' explicit assent to the exact proposal is effective", (t) => {
  const { first: { store }, second } = fixture(t);
  propose(store);
  const entry = { kind: "assent", proposalId: "v1", terms, text: "I accept." } as const;
  store.record(scope, source("request", "owner"), { kind: "request", text: terms });
  assent(second.store, "assistant");
  assert.throws(() => store.record(scope, source("repeat", "assistant", "assent"), entry), invalid);
  const other = { ...scope, projectId: "other" };
  assert.throws(() => store.record(other, source("different", "owner", "assent"), entry), invalid);
  for (const via of ["message", "summary", "summary", "inference", "tool", "question.answered"]) {
    const untrusted = { ...source("other", "owner"), via } as ContinuitySource;
    assert.throws(() => store.record(scope, untrusted, entry), invalid);
  }
  const forged = { ...entry, actor: "owner" };
  assert.throws(() => store.record(scope, source("other", "assistant", "assent"), forged), invalid);
  const wrongOwner = { ...source("other", "owner", "assent"), actorId: "alex2" };
  assert.throws(() => store.record(scope, wrongOwner, entry), invalid);
  const wrongBot = { ...source("other", "assistant", "assent"), actorId: "editor" };
  assert.throws(() => store.record(scope, wrongBot, entry), invalid);
  assert.throws(() => assent(store, "owner", "v1", terms.normalize()), invalid);
  assert.throws(() => assent(store, "owner", "v1", terms.trim()), invalid);
  assert.deepEqual(store.context(scope).agreements, []);
  assert.equal(store.context(scope).proposals[0]?.text, terms);
  assert.equal(store.context(scope).proposals[0]?.assistant?.id, "v1-assistant");
  assent(store, "owner");
  const { agreements, proposals } = second.store.context(scope);
  assert.deepEqual(proposals, []);
  assert.deepEqual(agreements, [{
    agreementId: "names", text: terms,
    source: { id: "v1", actor: "assistant", actorId: "alfred", at },
    owner: { id: "v1-owner", actor: "owner", actorId: "alex", at },
    assistant: { id: "v1-assistant", actor: "assistant", actorId: "alfred", at },
  }]);
});

test("a stale amendment or withdrawal cannot displace a newer agreement", (t) => {
  const { first: { store: a }, second: { store: b }, open } = fixture(t);
  propose(a);
  assent(b, "owner");
  assent(a, "assistant");
  propose(b, "v2", "Use a glossary", "v1");
  assent(a, "owner", "v2", "Use a glossary");
  assert.equal(b.context(scope).agreements[0]?.text, terms);
  assert.throws(() => propose(a, "rival", "Do not check", "v1"), invalid);
  propose(a, "v3", "Check two maps", "v2");
  assent(b, "assistant", "v3", "Check two maps");
  assent(a, "owner", "v3", "Check two maps");
  assert.throws(() => assent(b, "assistant", "v2", "Use a glossary"), invalid);
  const withdraw = (proposalId: string) => b.record(scope, source("stop", "owner", "withdrawal"), {
    kind: "withdrawal", proposalId, text: "Pause this agreement.",
  });
  assert.throws(() => withdraw("v1"), invalid);
  assert.equal(a.context(scope).agreements[0]?.source.id, "v3");
  propose(b, "v4", "Check three maps", "v3");
  assent(a, "owner", "v4", "Check three maps");
  withdraw("v3");
  assert.throws(() => assent(a, "assistant", "v4", "Check three maps"), invalid);
  assent(b, "owner", "v3", "Check two maps");
  const { store } = open();
  assert.deepEqual(store.context(scope).agreements, []);
  assert.deepEqual(store.context(scope).proposals, []);
  assert.equal(store.inspect(scope, "v1")?.entry.text, terms);
  assert.equal(store.inspect(scope, "v3-owner")?.entry.text, "I accept.");
  assert.deepEqual(store.inspect(scope, "v3")?.entry, {
    kind: "proposal", text: "Check two maps", previousId: "v2", agreementId: "names",
  });
  assert.equal(store.inspect(scope, "stop")?.entry.kind, "withdrawal");
  assert.throws(() => propose(a, "v5", terms, "v4"), invalid);
  propose(a, "v5", terms, "stop");
  assent(b, "owner", "v5");
  assert.deepEqual(store.context(scope).agreements, []);
  assent(a, "assistant", "v5");
  assert.equal(store.context(scope).agreements[0]?.source.id, "v5");
});

test("reopening restores only the selected project with attributable corrections and open decisions", (t) => {
  const { first, second, open } = fixture(t);
  const a = first.store;
  const b = second.store;
  a.record(scope, source("task", "owner"), { kind: "request", text: "Prepare a walking atlas." });
  a.record(scope, source("step1", "core", "verification"), { kind: "verified", text: "Mapped the route." });
  b.record(scope, source("step2", "core", "verification"), { kind: "verified", text: "Verified nine stops." });
  a.record(scope, source("print", "assistant"), { kind: "decision", text: "Print a proof?" });
  b.record(scope, source("size", "assistant"), { kind: "decision", text: "Which size?" });
  a.record(scope, source("answer", "owner"), { kind: "resolution", decisionId: "size", text: "A5." });
  a.record(scope, source("sign", "assistant"), { kind: "observation", text: "Two names on the sign." });
  a.record(scope, source("guess", "assistant"), { kind: "assumption", aboutId: "sign", text: "One place." });
  b.record(scope, source("other", "owner"), { kind: "assumption", aboutId: "sign", text: "Two places." });
  b.record(scope, source("fix", "owner"), { kind: "correction", aboutId: "guess", text: "Two separate doors." });
  a.record(scope, source("lesson", "assistant"), { kind: "lesson", aboutId: "fix", text: "Check the addresses." });
  propose(a);
  assent(b, "owner");
  assent(a, "assistant");
  const others: ContinuityScope[] = [
    { ...scope, principalId: "other" }, { ...scope, conversationId: "another" },
    { ...scope, projectId: "sights" }, { ...scope, botId: "editor" },
  ];
  for (const [i, project] of others.entries()) {
    b.record(project, source("separate-" + i, "owner", "message", project), { kind: "request", text: "Private project." });
    assert.throws(() => b.record(project, source("bad", "owner", "message", project), {
      kind: "correction", aboutId: "guess", text: "Not here.",
    }), invalid);
    assert.equal(a.inspect(project, "task"), undefined);
    assert.deepEqual(a.context(project).agreements, []);
    assert.equal(a.context(project).request?.text, "Private project.");
  }
  first.db.close();
  second.db.close();
  const { store } = open();
  const context = store.context(scope);
  assert.equal(context.request?.text, "Prepare a walking atlas.");
  assert.equal(context.lastVerified?.source.id, "step2");
  assert.deepEqual(context.pending.map((item) => item.text), ["Print a proof?"]);
  assert.deepEqual(context.evidence.map((item) => [item.kind, item.source.actorId, item.text]), [
    ["resolution", "alex", "A5."],
    ["observation", "alfred", "Two names on the sign."],
    ["assumption", "alfred", "One place."],
    ["assumption", "alex", "Two places."],
    ["correction", "alex", "Two separate doors."],
    ["lesson", "alfred", "Check the addresses."],
  ]);
  assert.equal(store.inspect(scope, "guess")?.entry.text, "One place.");
  const [agreement] = context.agreements;
  assert.ok(agreement);
  assert.deepEqual(Buffer.from(agreement.text), Buffer.from(terms));
  for (const ref of [agreement.source, agreement.owner, agreement.assistant]) {
    assert.equal(store.inspect(scope, ref.id)?.source.actorId, ref.actorId);
  }
  assert.doesNotMatch(JSON.stringify(context), /Private project|Mapped the route|session|reasoning|signature|provider|token|credential|portable|via|grant|budget|tools/);
});

test("only owner selection records a memory or instruction, with no authority attached", (t) => {
  const { first: { store }, second } = fixture(t);
  for (const kind of ["memory", "instruction"] as const) {
    const entry = { kind, text: "Show walking distances." };
    assert.throws(() => store.record(scope, source(kind, "owner"), entry), invalid);
    assert.throws(() => second.store.record(scope, source(kind, "assistant", "selection"), entry), invalid);
    store.record(scope, source(kind, "owner", "selection"), entry);
  }
  assert.deepEqual(second.store.context(scope).evidence.map((item) => item.kind), ["memory", "instruction"]);
});

test("the same source cannot change meaning or carry unapproved values", (t) => {
  const { first: { store }, second } = fixture(t);
  const s = source("one", "owner");
  const entry = { kind: "observation", text: "Looks open." } as const;
  store.record(scope, s, entry);
  second.store.record(scope, s, { text: entry.text, kind: "observation" });
  assert.throws(() => second.store.record(scope, s, { ...entry, text: "Closed." }), invalid);
  assert.throws(() => second.store.record(scope, source("one", "assistant"), entry), invalid);
  assert.throws(() => second.store.record({ ...scope, botId: "editor" }, s, entry), invalid);
  const fresh = source("two", "owner");
  const rejected = [
    { ...entry, reasoning: "private-marker" }, { ...entry, provider: { signature: "private-marker" } },
    { ...entry, text: "api_key=private-marker" }, { ...entry, text: "\ud800" }, { ...entry, text: " " },
    { ...entry, grants: ["private-marker"] },
  ];
  for (const value of rejected) {
    assert.throws(() => second.store.record(scope, fresh, value), invalid);
  }
  const privateSource = { ...fresh, portable: false } as unknown as ContinuitySource;
  assert.throws(() => second.store.record(scope, privateSource, entry), invalid);
  assert.equal(store.inspect(scope, "two"), undefined);
  assert.equal(store.context(scope).evidence.length, 1);
  assert.doesNotMatch(JSON.stringify(store.context(scope)), /private-marker/);
});

test("incomplete or incompatible stored evidence fails closed on both connections and restart", (t) => {
  const { first, second, open } = fixture(t);
  propose(first.store);
  assent(first.store, "owner");
  assent(second.store, "assistant");
  first.db.exec("UPDATE continuity_events SET record = '{}' WHERE id = 'v1-owner'");
  assert.throws(() => second.store.context(scope), invalid);
  assert.throws(() => open().store.context(scope), invalid);
  first.db.exec("UPDATE continuity_schema SET version = 2");
  assert.throws(() => open(), invalid);
  assert.throws(() => second.store.context({ ...scope, projectId: "new" }), invalid);
});

test("a missing withdrawal cannot revive consent", (t) => {
  const { first, second, open } = fixture(t);
  propose(first.store);
  assent(first.store, "owner");
  assent(second.store, "assistant");
  second.store.record(scope, source("stop", "assistant", "withdrawal"), {
    kind: "withdrawal", proposalId: "v1", text: "Withdraw.",
  });
  assert.deepEqual(first.store.context(scope).agreements, []);
  first.db.exec("UPDATE continuity_events SET scope = 'misplaced' WHERE id = 'stop'");
  assert.throws(() => second.store.context(scope), invalid);
  assert.throws(() => open().store.context(scope), invalid);
});
