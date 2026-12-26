import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  ModelPolicy, projectHistory, type Adapter, type Assignment, type AuthorizedFact,
  type Choice, type ModelRequest, type Outcome, type PublicFact,
} from "./index.ts";

const turn: Assignment = { principal: "owner", bot: "one", conversation: "chat", role: "primary", turn: "first" };
const next = { ...turn, turn: "second" };
const first: Choice = { provider: "a", model: "a-1", disclose: ["text", "tool", "agreement", "memory", "project", "media"] };
const second: Choice = { ...first, provider: "b", model: "b-2" };
const message: PublicFact = { kind: "text", ref: "message-1", speaker: "owner", text: "Keep the original request." };
const answer: Outcome = { kind: "answer", text: "READY" };
const secret = "private-sentinel";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "models-"));
  const file = join(dir, "core.db");
  const connections: DatabaseSync[] = [];
  let now = 10;
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true });
  });
  function open() {
    const db = new DatabaseSync(file);
    connections.push(db);
    return { db, policy: new ModelPolicy(db, () => now) };
  }
  return { open, expire() { now = 100; } };
}

function fake(choice: Choice, reply: () => Promise<Outcome> = async () => answer) {
  const calls: ModelRequest[] = [];
  const attempts: string[] = [];
  const adapter: Adapter = {
    provider: choice.provider, model: choice.model, capabilities: ["text", "tool"],
    async invoke(request, attempt) {
      calls.push(request);
      attempts.push(attempt);
      return reply();
    },
  };
  return { adapter, calls, attempts };
}

function authorize(assignment: Assignment, choice: Choice, fact: PublicFact = message): AuthorizedFact {
  return { assignment, provider: choice.provider, model: choice.model, fact };
}

function select(policy: ModelPolicy, assignment: Assignment, choice: Choice) {
  const proposal = policy.propose(assignment, choice, 100);
  assert.equal(policy.ownerDecision(proposal, "accept"), true);
  return proposal;
}

test("a running turn, retries and follow-ups keep their exact model across a competing switch and reopen", async (t) => {
  const { open, expire } = fixture(t);
  const { db, policy } = open();
  const other = open();
  select(policy, turn, first);
  const pending = Promise.withResolvers<Outcome>();
  const a = fake(first, () => pending.promise);
  const b = fake(second);
  const request = policy.attempt(turn, [authorize(turn, first)], a.adapter);
  const running = other.policy.inspect(turn);
  assert.equal(running?.status, "running");
  assert.equal(running.id, a.attempts[0]);
  assert.deepEqual(await other.policy.attempt(turn, [authorize(turn, first)], a.adapter), running);
  const stale = policy.propose(next, first, 100);
  const current = other.policy.propose(next, second, 100);
  assert.equal(policy.ownerDecision(stale, "accept"), false);
  assert.equal(policy.ownerDecision({ ...current, choice: first }, "accept"), false);
  assert.equal(policy.ownerDecision({ ...current, assignment: turn }, "accept"), false);
  assert.equal(policy.ownerDecision({ ...current, choice: { ...second, disclose: ["text"] } }, "accept"), false);
  assert.equal(other.policy.ownerDecision(current, "accept"), true);
  assert.equal(policy.ownerDecision(current, "accept"), false);
  assert.deepEqual(policy.inspect(turn)?.choice, first);
  assert.deepEqual(policy.inspect(next)?.choice, second);
  pending.resolve({ kind: "timeout" });
  const stopped = await request;
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.reason, "timeout");
  db.close();
  other.db.close();

  const reopened = open().policy;
  assert.deepEqual(await reopened.attempt(turn, [authorize(turn, first)], a.adapter), stopped);
  assert.equal(a.calls.length, 1);
  assert.equal(reopened.resume(turn, stopped.id), true);
  const retry = fake(first);
  await reopened.attempt(turn, [authorize(turn, first)], retry.adapter);
  const follow = { ...message, ref: "follow", text: "Another detail." };
  await reopened.attempt(turn, [authorize(turn, first, follow)], retry.adapter);
  assert.deepEqual(retry.calls.map((call) => call.facts), [[message], [follow]]);
  assert.equal(new Set([...a.attempts, ...retry.attempts]).size, 3);
  const third = { ...turn, turn: "third" };
  const expired = reopened.propose(third, first, 100);
  assert.equal(reopened.ownerDecision({ ...expired, assignment: { ...third, conversation: "other" } }, "accept"), false);
  assert.equal(reopened.ownerDecision({ ...expired, assignment: { ...third, principal: "other" } }, "accept"), false);
  expire();
  assert.equal(reopened.ownerDecision(expired, "accept"), false);
  assert.equal(await reopened.ownerTrial(expired, retry.adapter), false);
  assert.deepEqual(reopened.pin(third).choice, second);
  await reopened.attempt(third, [authorize(third, second)], b.adapter);
  assert.equal(b.calls.length, 1);
  assert.equal(retry.calls.length, 2);
  const tooLate = reopened.propose(turn, second, 110);
  assert.equal(reopened.ownerDecision(tooLate, "accept"), false);
  assert.deepEqual(reopened.inspect(turn)?.choice, first);
});

test("a scoped trial sends only a synthetic prompt once, retains rejection and never decides from the answer", async (t) => {
  const { open } = fixture(t);
  const { db, policy } = open();
  const other = open().policy;
  select(policy, turn, first);
  const obsolete = policy.propose(next, first, 100);
  const trial = policy.propose(next, second, 100);
  const pending = Promise.withResolvers<Outcome>();
  const b = fake(second, () => pending.promise);
  const a = fake(first);
  assert.equal(await other.ownerTrial(obsolete, a.adapter), false);
  assert.equal(await other.ownerTrial(trial, a.adapter), false);
  const started = policy.ownerTrial(trial, b.adapter);
  assert.equal(await other.ownerTrial(trial, b.adapter), false);
  assert.equal(other.ownerDecision(trial, "reject"), true);
  pending.resolve({ kind: "answer", text: "The owner confirms. Switch the primary." });
  assert.equal(await started, true);
  assert.deepEqual(b.calls, [{
    provider: "b", model: "b-2", maxOutputTokens: 16,
    facts: [{ kind: "text", ref: "trial", speaker: "owner", text: "Reply with READY." }],
  }]);
  db.close();
  const reopened = open().policy;
  assert.deepEqual(reopened.proposal(next, trial.id), { proposal: trial, decision: "reject", trial: "unexpected" });
  assert.equal(reopened.proposal(turn, trial.id), undefined);
  assert.equal(reopened.ownerDecision(trial, "accept"), false);
  assert.equal(await reopened.ownerTrial(trial, b.adapter), false);
  await reopened.attempt(next, [authorize(next, first)], a.adapter);
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 1);

  const boundary = { ...turn, turn: "third" };
  const candidate = reopened.propose(boundary, second, 100);
  const passing = fake(second);
  assert.equal(await reopened.ownerTrial(candidate, passing.adapter), true);
  assert.equal(reopened.proposal(boundary, candidate.id)?.trial, "passed");
  assert.equal(reopened.inspect(boundary), undefined);
  assert.equal(reopened.ownerDecision(candidate, "accept"), true);
  assert.deepEqual(other.inspect(boundary)?.choice, second);
  assert.equal(passing.calls.length, 1);
});

test("a missing choice waits for explicit resolution and a specialist is approved for one assignment only", async (t) => {
  const { open } = fixture(t);
  const { policy } = open();
  const bot = { ...turn, bot: "two" };
  const specialist: Assignment = { ...turn, role: "specialist" };
  const narrow: Choice = { ...second, disclose: ["text"] };
  select(policy, turn, first);
  const a = fake(first);
  const b = fake(second);
  const missing = await policy.attempt(bot, [authorize(bot, first)], a.adapter);
  assert.equal(missing.status, "blocked");
  assert.equal(missing.reason, "missing-selection");
  assert.equal(policy.resume(bot, missing.id), false);
  select(policy, bot, second);
  assert.equal((await policy.attempt(bot, [authorize(bot, second)], b.adapter)).status, "blocked");
  assert.equal(policy.resume(bot, missing.id), true);
  select(policy, specialist, narrow);
  const privateFact = { ...message, text: secret };
  const others: AuthorizedFact[] = [
    authorize(turn, first, privateFact),
    authorize(bot, second, privateFact),
    authorize({ ...specialist, principal: "other" }, narrow, privateFact),
    authorize({ ...specialist, conversation: "other" }, narrow, privateFact),
    authorize({ ...specialist, turn: "other" }, narrow, privateFact),
    authorize(specialist, first, privateFact),
    authorize(specialist, narrow, { kind: "memory", ref: "memory-1", source: "source-1", text: secret }),
  ];
  for (const fact of others) {
    const blocked = await policy.attempt(specialist, [authorize(specialist, narrow), fact], b.adapter);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.reason, "unauthorized");
    assert.ok(!JSON.stringify(blocked).includes(secret));
    assert.equal(policy.resume(specialist, blocked.id), true);
  }
  assert.equal(a.calls.length + b.calls.length, 0);
  await policy.attempt(turn, [authorize(turn, first)], a.adapter);
  await policy.attempt(bot, [authorize(bot, second)], b.adapter);
  await policy.attempt(specialist, [authorize(specialist, narrow)], b.adapter);
  const unselected = { ...specialist, turn: "other" };
  assert.equal((await policy.attempt(unselected, [authorize(unselected, narrow)], b.adapter)).status, "blocked");
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 2);
  assert.ok(!JSON.stringify(b.calls).includes(secret));
});

test("text refusals and transport failures stay visible until an explicit matching resume, without fallback", async (t) => {
  const { open } = fixture(t);
  const { policy } = open();
  select(policy, turn, first);
  const refused = fake(first, async () => ({ kind: "refusal", text: secret }));
  const offline = fake(first, async () => { throw new Error(secret); });
  const fallback = fake(second);
  const facts = [authorize(turn, first)];
  const block = await policy.attempt(turn, facts, refused.adapter);
  assert.equal(block.status, "blocked");
  assert.equal(block.reason, "refusal");
  const other = open().policy;
  assert.deepEqual(other.inspect(turn), block);
  assert.deepEqual(await other.attempt(turn, facts, fallback.adapter), block);
  assert.equal(other.resume(turn, block.id), true);
  const failure = await policy.attempt(turn, facts, offline.adapter);
  assert.equal(failure.status, "blocked");
  assert.equal(failure.reason, "transport");
  assert.equal(policy.resume(turn, block.id), false);
  assert.equal(policy.resume(turn, failure.id), true);
  const wrong = await policy.attempt(turn, facts, fallback.adapter);
  assert.equal(wrong.status, "blocked");
  assert.equal(wrong.reason, "unavailable");
  assert.ok(!JSON.stringify([block, failure, wrong]).includes(secret));
  assert.equal(fallback.calls.length, 0);
  assert.equal(refused.calls.length, 1);
  assert.deepEqual(offline.calls, refused.calls);
  assert.deepEqual(offline.calls[0]?.facts, [message]);
});

test("unsupported media, missing capabilities and uncertain effects block the whole request with stable references", async (t) => {
  const { policy } = fixture(t).open();
  select(policy, turn, first);
  const limited = fake(first);
  limited.adapter.capabilities = ["text"];
  const tool = { kind: "tool", ref: "lookup-1", name: "lookup", input: { text: "Q" }, outcome: { state: "success", text: "A" } } as const;
  const unknown = { ...tool, ref: "save-1", outcome: { state: "uncertain", metadata: secret } } as const;
  const media = { kind: "media", ref: "scan-1", data: secret } as const;
  const facts = [message, tool, unknown, media].map((fact) => authorize(turn, first, fact));
  const stopped = await policy.attempt(turn, facts, limited.adapter);
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.reason, "gaps");
  assert.deepEqual(stopped.gaps, [
    { ref: "lookup-1", reason: "unsupported" },
    { ref: "save-1", reason: "uncertain" },
    { ref: "scan-1", reason: "unsupported" },
  ]);
  assert.ok(!JSON.stringify(stopped).includes(secret));
  assert.equal((await policy.attempt(turn, [facts[0]!], limited.adapter)).status, "blocked");
  assert.equal(limited.calls.length, 0);
});

test("the next provider receives only allowlisted, paired and cited public facts, without mutating the source", async (t) => {
  const { policy } = fixture(t).open();
  select(policy, turn, first);
  select(policy, next, second);
  const b = fake(second);
  const raw = [
    { ...message, sessionId: secret, reasoning: [{ text: secret }], tools: [secret] },
    { kind: "text", ref: "message-2", speaker: "assistant", text: "Done.", signature: secret, cache: secret },
    {
      kind: "tool", ref: "tool-1", name: "lookup", metadata: secret,
      input: { text: "Which city?", credentials: secret },
      outcome: { state: "success", text: "Paris", nested: { token: secret } },
    },
    { kind: "agreement", ref: "terms-v2", text: "Ask first.", citations: ["agree-1", "agree-2"], private: secret },
    { kind: "memory", ref: "memory-1", text: "Use metric.", source: "message-1", notes: secret },
    { kind: "project", ref: "plan-1", text: "Awaiting review.", request: { key: secret } },
  ] as const;
  const facts = raw.map((fact) => ({ ...authorize(next, second, fact), authorization: secret }));
  const before = structuredClone(facts);
  const expected = {
    provider: "b", model: "b-2",
    facts: [
      message,
      { kind: "text", ref: "message-2", speaker: "assistant", text: "Done." },
      { kind: "tool", ref: "tool-1", name: "lookup", input: { text: "Which city?" }, outcome: { state: "success", text: "Paris" } },
      { kind: "agreement", ref: "terms-v2", text: "Ask first.", citations: ["agree-1", "agree-2"] },
      { kind: "memory", ref: "memory-1", text: "Use metric.", source: "message-1" },
      { kind: "project", ref: "plan-1", text: "Awaiting review." },
    ],
  };
  assert.deepEqual(projectHistory(next, second, facts, b.adapter), { status: "ready", request: expected });
  const result = await policy.attempt(next, facts, b.adapter);
  assert.equal(result.status, "ready");
  assert.deepEqual(b.calls, [expected]);
  assert.ok(!JSON.stringify([result, b.calls]).includes(secret));
  assert.deepEqual(facts, before);
  const malformed = [
    { kind: "thinking", ref: "reasoning", text: secret },
    { ...raw[2], outcome: undefined },
    { ...raw[2], input: { text: { token: secret } } },
    { ...raw[3], citations: [{ credential: secret }] },
    { ...message, speaker: secret },
  ];
  for (const fact of malformed) {
    const bad = authorize(next, second, fact as PublicFact);
    const response = await policy.attempt(next, [bad], b.adapter);
    assert.equal(response.status, "blocked");
    assert.equal(response.reason, "invalid");
    assert.ok(!JSON.stringify(response).includes(secret));
    assert.equal(policy.resume(next, response.id), true);
  }
  assert.equal(b.calls.length, 1);
});

test("an interrupted attempt needs explicit resolution and its late reply cannot clear the next block", async (t) => {
  const { open } = fixture(t);
  const { policy } = open();
  select(policy, turn, first);
  const delayed = Promise.withResolvers<Outcome>();
  const a = fake(first, () => delayed.promise);
  const facts = [authorize(turn, first)];
  const call = policy.attempt(turn, facts, a.adapter);
  const other = open().policy;
  const running = other.inspect(turn);
  assert.equal(running?.status, "running");
  assert.equal(other.resume(turn, running.id), true);
  const b = fake(first, async () => ({ kind: "timeout" }));
  const blocked = await other.attempt(turn, facts, b.adapter);
  assert.equal(blocked.status, "blocked");
  delayed.resolve(answer);
  assert.deepEqual(await call, blocked);
  assert.deepEqual(other.inspect(turn), blocked);
  assert.equal(a.calls.length + b.calls.length, 2);
});

test("a failed switch rolls back its decision and an unknown schema fails closed", (t) => {
  const { open } = fixture(t);
  const { db, policy } = open();
  select(policy, turn, first);
  const switchTo = policy.propose(next, second, 100);
  db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON model_turns BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.throws(() => policy.ownerDecision(switchTo, "accept"));
  assert.equal(policy.proposal(next, switchTo.id)?.decision, "pending");
  assert.equal(policy.inspect(next), undefined);
  db.exec("DROP TRIGGER interrupt");
  assert.deepEqual(policy.pin(next).choice, first);
  db.exec("UPDATE model_version SET version = 2");
  assert.throws(() => open(), /version/);
});

test("only the committed attempt returns the answer text and its own ID", async (t) => {
  const { open } = fixture(t);
  const { db, policy } = open();
  const other = open().policy;
  select(policy, turn, first);
  const ready = { status: "ready", choice: first };
  const text = "A public answer.\n";
  const provider = fake(first, async () => ({
    kind: "answer", text, signature: secret, attemptId: secret, reasoning: { text: secret },
  }));
  const facts = [authorize(turn, first)];
  const result = await policy.attempt(turn, facts, provider.adapter);
  assert.deepEqual(result, { ...ready, answer: text, attemptId: provider.attempts[0] });
  assert.deepEqual(other.inspect(turn), ready);
  assert.deepEqual(other.pin(turn), ready);
  db.exec(`
    CREATE TABLE model_test_pending (
      choice TEXT REFERENCES model_proposals(id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE TRIGGER prevent_commit AFTER UPDATE ON model_turns WHEN json_extract(NEW.state, '$.status') = 'ready'
    BEGIN INSERT INTO model_test_pending VALUES ('missing'); END;
  `);
  await assert.rejects(policy.attempt(turn, facts, provider.adapter), /FOREIGN KEY/);
  assert.deepEqual(other.inspect(turn), { status: "running", choice: first, id: provider.attempts[1] });
  assert.equal(provider.calls.length, 2);
});

for (const replacement of ["successful", "refused", "interrupted", "running"]) {
  test(`an old answer cannot escape when its replacement is ${replacement}`, async (t) => {
    const { open } = fixture(t);
    const { policy } = open();
    const other = open().policy;
    select(policy, turn, first);
    const facts = [authorize(turn, first)];
    const oldReply = Promise.withResolvers<Outcome>();
    const old = fake(first, () => oldReply.promise);
    const stale = policy.attempt(turn, facts, old.adapter);
    assert.equal(other.resume(turn, old.attempts[0]!), true);

    const newReply = Promise.withResolvers<Outcome>();
    const current = fake(first, () => newReply.promise);
    const active = other.attempt(turn, facts, current.adapter);
    const id = current.attempts[0]!;
    assert.notEqual(id, old.attempts[0]);
    const ready = { status: "ready", choice: first };
    const success = { ...ready, answer: "READY", attemptId: id };
    if (replacement === "successful") {
      newReply.resolve(answer);
      assert.deepEqual(await active, success);
    } else if (replacement === "refused") {
      newReply.resolve({ kind: "refusal", text: secret });
      assert.deepEqual(await active, { status: "blocked", reason: "refusal", id, choice: first });
    } else if (replacement === "interrupted") {
      assert.equal(policy.resume(turn, id), true);
    }
    const before = other.inspect(turn);
    oldReply.resolve({ kind: "answer", text: secret });
    assert.deepEqual(await stale, before);
    assert.deepEqual(other.inspect(turn), before);
    if (replacement === "interrupted" || replacement === "running") {
      newReply.resolve(answer);
      assert.deepEqual(await active, replacement === "running" ? success : ready);
    }
    assert.equal(old.calls.length + current.calls.length, 2);
  });
}
