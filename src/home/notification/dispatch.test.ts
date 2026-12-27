import assert from "node:assert/strict";
import { test } from "node:test";

import { preview, reply, scratch, write } from "./fixture.ts";

const message = "message.created";
const run = "run.updated";
const asked = "question.asked";
const answered = "question.answered";

function confirmation(runId: string) {
  return [
    "Alfred 想问你：home / computer_write",
    "operationId：write." + runId,
    "botId：alfred",
    "profile：operate",
    "grantRevision：1",
    "computer…",
  ].join("\n");
}

test("home pushes only new replies and non-actionable confirmations across viewer and dispatcher restarts", { timeout: 45_000 }, async (t) => {
  const f = await scratch(t);
  const off = f.unconfigured();
  const old = await f.exchange("history");
  assert.equal(old.id, 3);
  await off();
  assert.equal(f.cursor(), undefined);
  assert.deepEqual(f.attempts, []);

  await f.start();
  await f.checkpoint(4);
  assert.deepEqual(f.attempts, []);
  await f.upload();
  const outgoing = await f.exchange("current");
  assert.equal(outgoing.id, 7);
  assert.equal(outgoing.data.text, reply);
  assert.ok(f.deltas.length > 1);
  assert.equal(f.deltas.join(""), reply);
  await f.attempt(outgoing, preview + "…", { status: 200 });
  await f.checkpoint(8);
  await f.replay(4);

  await f.post(write, 202);
  const [, , question] = await f.committed(8, [message, run, asked]);
  assert.ok(question?.type === asked);
  const { runId, id, questions } = question.data;
  const card = f.home.inspect(runId).card;
  assert.ok(card && card.header === "外部操作");
  assert.deepEqual(questions, [card]);
  assert.deepEqual(card.options.map(option => option.label), ["确认", "不要"]);
  const body = confirmation(runId);
  await f.attempt(question, body, { status: 0, reason: "No response" });
  await f.checkpoint(11);
  assert.equal(f.registered(), true);
  assert.equal(f.home.inspect(runId).operation?.outcome, "waiting");
  assert.equal(f.jobs(), 0);
  await f.stop();

  const [, , recovered] = await f.replay(8);
  assert.deepEqual(recovered, question);
  assert.ok(recovered?.type === asked);
  const prompt = recovered.data.questions[0]!;
  const tap = { type: "question.answer", questionId: recovered.data.id, answers: { [prompt.question]: "确认" } };
  await f.post({ ...tap, answers: { [body]: "确认" } }, 400);
  assert.equal(f.home.inspect(runId).operation?.outcome, "waiting");
  assert.equal(f.jobs(), 0);
  await f.post(tap, 202);
  await f.post(tap, 404);
  await f.finishWrite();
  const [decision, result, done] = await f.committed(11, [answered, message, run]);
  assert.deepEqual(decision?.data, { id, runId, answers: tap.answers });
  assert.ok(result?.type === message && result.data.direction === "out" && result.data.runId === runId);
  assert.equal(result.data.text, f.receipt);
  assert.ok(done?.type === run && done.data.id === runId && done.data.status === "done");
  assert.equal(f.home.inspect(runId).operation?.outcome, "written");
  assert.deepEqual(f.home.inspect(runId).devices, { submit: f.ownerId, answer: f.ownerId });
  assert.equal(f.cursor(), 11);
  assert.deepEqual(f.attempts, [7, 11]);

  await f.start();
  await f.attempt(result, f.receipt, { status: 503, reason: "ServiceUnavailable" });
  await f.checkpoint(14);
  assert.equal(f.registered(), true);
  await f.post(write, 200);
  await f.post(tap, 404);
  await f.replay(0);
  assert.equal(f.home.inspect(runId).operation?.outcome, "written");
  assert.equal(f.home.inspect(runId).attempts.length, 2);
  assert.equal(f.jobs(), 1);
  assert.equal(f.calls(), 4);

  await f.post({ ...write, clientId: "cancel" }, 202);
  const [, , pending] = await f.committed(14, [message, run, asked]);
  assert.ok(pending?.type === asked);
  const stopped = pending.data.runId;
  assert.notEqual(stopped, runId);
  await f.attempt(pending, confirmation(stopped), { status: 200 });
  await f.checkpoint(17);
  await f.post({ type: "run.stop", runId: stopped }, 202);
  await f.post({ ...tap, questionId: pending.data.id }, 404);
  const [cancelled, end] = await f.committed(17, [answered, run]);
  assert.deepEqual(cancelled?.data, { id: pending.data.id, runId: stopped, cancelled: true, answers: {} });
  assert.ok(end?.type === run && end.data.id === stopped && end.data.status === "stopped");
  await f.checkpoint(19);
  await f.replay(0);
  await f.stop();
  assert.equal(f.home.inspect(stopped).operation?.outcome, "stopped");
  assert.equal(f.calls(), 5);
  assert.equal(f.jobs(), 1);
  assert.deepEqual(f.attempts, [7, 11, 13, 17]);
});

test("retirement drops only the registration and revocation excludes an already committed reply", { timeout: 30_000 }, async (t) => {
  const f = await scratch(t);
  await f.start();
  await f.checkpoint(0);
  const retired = await f.exchange("retired");
  await f.attempt(retired, preview + "…", { status: 410, reason: "Unregistered" });
  await f.checkpoint(4);
  assert.equal(f.registered(), false);
  await f.exchange("unregistered");
  await f.checkpoint(8);
  assert.deepEqual(f.attempts, [3]);

  await f.register();
  const held = await f.exchange("replacement");
  await f.sending();
  assert.equal(f.cursor(), 10);
  const later = await f.exchange("last");
  assert.equal(later.id, 15);
  await f.revoke();
  await f.attempt(held, preview + "…", { status: 200 });
  await f.checkpoint(16);
  await f.stop();
  assert.deepEqual(f.attempts, [3, 11]);
  assert.equal(f.calls(), 4);
  assert.equal(f.jobs(), 0);
});
