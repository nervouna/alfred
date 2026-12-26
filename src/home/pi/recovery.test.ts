import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, LiveDoc, ToolResultEntry, type Conversation, type Submission } from "@earendil-works/pi-durable";
import { Approval, fixture } from "./fixture.ts";
import { first, pending, thinking, unfinished, until } from "./scenario.ts";

function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfred-pi-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function child(script: string, file: string, signal: NodeJS.Signals | null): unknown {
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, script), file], {
    env: { HOME: path.dirname(file) },
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, signal, result.stderr);
  assert.equal(result.status, signal ? null : 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function answer(submission: Submission) {
  const result = await submission.wait(withAbortSignal(AbortSignal.timeout(10_000), context));
  assert.equal(result.status, "done");
  assert.equal(result.type, "input");
  return result;
}

async function transcript(root: Conversation) {
  const page = await root.entries({ order: "ascending" }, 32, undefined, context);
  assert.equal(page.next, undefined);
  return page.items;
}

async function assistants(root: Conversation) {
  const entries = await transcript(root);
  return entries.filter(AssistantEntry.is).map((entry) => {
    const message = entry.model?.[0];
    assert.equal(message?.role, "assistant");
    return { id: entry.id, reason: message.stopReason, content: message.content };
  });
}

test("Pi retries an answer killed after SQLite persisted a thinking delta and partial text", async (t) => {
  const file = path.join(scratch(t), "crash.sqlite");
  const receipt = child("crash.ts", file, "SIGKILL");
  const partial = [fauxThinking(thinking), fauxText(unfinished)];
  const retry = fixture([fauxAssistantMessage("Recovered")]);
  const history = await retry.open(file, async (harness, root) => {
    const live = await harness.snapshot(LiveDoc, root.id, context);
    assert.deepEqual(live?.generation?.message?.content, partial);
    assert.equal(live?.generation?.attempt, 1);
    const id = live?.run?.inputs[0];
    assert.ok(id);
    assert.deepEqual(receipt, { id, modelCalls: 1, writes: [] });
    assert.deepEqual(await assistants(root), []);
    const submission = await harness.submission(id, context);
    assert.ok(submission);
    const done = await answer(submission);
    assert.equal(done.requestId, first.requestId);
    const entries = await assistants(root);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.reason, "aborted");
    assert.deepEqual(entries[0]?.content, partial);
    assert.deepEqual(entries[1], { id: done.answer, reason: "stop", content: [fauxText("Recovered")] });
    return entries;
  });
  assert.deepEqual(retry.calls, { modelCalls: 1, writes: [] });

  const followUp = fixture([fauxAssistantMessage("Still readable")]);
  await followUp.open(file, async (harness, root) => {
    const live = await harness.snapshot(LiveDoc, root.id, context);
    assert.ok(live);
    assert.equal(live.generation, undefined);
    assert.deepEqual(await assistants(root), history);
    const done = await answer(await root.submit({ type: "input", content: "Continue" }, context));
    assert.deepEqual(await assistants(root), [
      ...history,
      { id: done.answer, reason: "stop", content: [fauxText("Still readable")] },
    ]);
  });
  assert.deepEqual(followUp.calls, { modelCalls: 1, writes: [] });
});

test("Pi 1.12.0 recovers the parked 1.7.0 gate on independent copies", async (t) => {
  const dir = scratch(t);
  const source = path.join(dir, "original.sqlite");
  const receipt = child("legacy.ts", source, null);
  const bytes = fs.readFileSync(source);

  for (const allow of [true, false]) {
    const decision = allow ? "approved" : "declined";
    await t.test(decision, async () => {
      const file = path.join(dir, decision + ".sqlite");
      fs.copyFileSync(source, file);
      const upgrade = fixture([fauxAssistantMessage(decision)]);
      const saved = await upgrade.open(file, async (harness, root) => {
        const live = await harness.snapshot(LiveDoc, root.id, context);
        const slot = live?.tools?.[0];
        assert.equal(slot?.status, "sleeping");
        assert.equal(slot.callId, "save-1");
        const taskId = slot.taskId;
        assert.ok(taskId);
        const id = live?.run?.inputs[0];
        assert.ok(id);
        const request = await harness.submission(id, context);
        assert.ok(request);
        const state = await request.status(context);
        assert.equal(state.status, "placed");
        assert.equal(state.requestId, pending.requestId);
        const prior = await answer(await root.submit(first, context));
        assert.deepEqual(receipt, { prior, id, taskId, modelCalls: 2, writes: [] });
        await until("the recovered gate to park", async () => {
          const task = await harness.getTask(taskId, context);
          if (task?.state.status === "sleeping" && !harness.wake().active) return task;
        });
        assert.deepEqual(upgrade.calls, { modelCalls: 0, writes: [] });
        assert.equal(await harness.signal(taskId, Approval, slot.callId, allow, context), "delivered");
        const completed = await answer(request);
        assert.equal(completed.entry, state.entry);
        const entries = await transcript(root);
        const results = entries.filter(ToolResultEntry.is);
        assert.equal(results.length, 1);
        const result = results[0]?.model?.[0];
        assert.equal(result?.role, "toolResult");
        assert.equal(result.toolCallId, slot.callId);
        assert.equal(result.isError, !allow);
        if (!allow) assert.equal(results[0]?.data?.diagnostics[0]?.code, "blocked");
        const messages = await assistants(root);
        assert.deepEqual(messages.map((item) => item.reason), ["stop", "toolUse", "stop"]);
        assert.deepEqual(messages[0], { id: prior.answer, reason: "stop", content: [fauxText("Hello")] });
        assert.deepEqual(messages[2], { id: completed.answer, reason: "stop", content: [fauxText(decision)] });
        return { entries, prior, completed };
      });
      assert.deepEqual(upgrade.calls, { modelCalls: 1, writes: allow ? ["note"] : [] });

      const replay = fixture([]);
      await replay.open(file, async (harness, root) => {
        assert.ok(await harness.snapshot(LiveDoc, root.id, context));
        assert.deepEqual(await answer(await root.submit(first, context)), saved.prior);
        assert.deepEqual(await answer(await root.submit(pending, context)), saved.completed);
        await harness.waitForIdle(withAbortSignal(AbortSignal.timeout(10_000), context));
        assert.deepEqual(await transcript(root), saved.entries);
      });
      assert.deepEqual(replay.calls, { modelCalls: 0, writes: [] });
    });
  }

  await t.test("a damaged copy fails before any model or tool work and stays damaged", async () => {
    const file = path.join(dir, "invalid.sqlite");
    fs.copyFileSync(source, file);
    fs.truncateSync(file, 64);
    const invalid = fs.readFileSync(file);
    const recovery = fixture([]);
    await assert.rejects(recovery.open(file, async (harness) => harness.resume()), /database|SQLite/i);
    assert.deepEqual(recovery.calls, { modelCalls: 0, writes: [] });
    assert.deepEqual(fs.readFileSync(file), invalid);
  });
  assert.deepEqual(fs.readFileSync(source), bytes);
});
