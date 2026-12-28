import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { confirmation } from "../../agent/confirmation.ts";
import type { Event, Message, Run } from "../../api/schema.ts";
import { EventLog } from "../../events.ts";
import { AppFeed } from "../feed/index.ts";
import { Deliveries } from "../gateway/events.ts";
import type { TurnHome } from "../turn/index.ts";
import { openAppRunView, openRunView } from "./index.ts";

const at = "2026-01-02T00:00:00.000Z";
const selected = { directBotId: "guide" };
const main: Run = {
  id: "k7m2qa", kind: "task", title: "Main", status: "running", startedAt: at, costUsd: 0, files: [],
};
const guide: Run = { ...main, id: "r4f7ma", title: "Route", botId: "guide" };
const done: Run = { ...guide, status: "done", model: "cedar", costUsd: 0.00001, endedAt: at };
const stopped: Run = { ...done, status: "stopped" };
const card = { id: "write-" + main.id, runId: main.id };
const question = {
  question: "Write?", header: "Write", multiSelect: false,
  options: ["Yes", "No"].map(label => ({ label, description: "" })),
};
const ask: Event = { id: 0, type: "question.asked", at, data: { ...card, questions: [question] } };

function message(run: Run, direction: Message["direction"] = "in", overrides: Partial<Message> = {}): Event {
  const data: Message = {
    id: direction + "-" + run.id, channel: "app", at, runId: run.id, direction, text: run.title, files: [],
    ...(run.botId && { botId: run.botId }), ...(direction === "in" && { clientId: run.id }), ...overrides,
  };
  return { id: 0, type: "message.created", at, data };
}

function header(data: Run): Event {
  return { id: 0, type: "run.updated", at, data };
}

function scratch(t: TestContext) {
  const path = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "paired-"));
  t.after(() => fs.rmSync(path, { recursive: true, force: true }));
  return path;
}

function fixture(t: TestContext, ...events: Event[]) {
  const directory = scratch(t);
  const history: Event[] = [];
  function append(...items: Event[]) {
    for (const item of items) history.push({ ...item, id: history.length + 1 });
  }
  append(...events);
  const home = new Deliveries({ events: () => [], subscribe: () => () => {} } as unknown as TurnHome, () => false);
  t.mock.method(home, "lastId", () => history.length);
  t.mock.method(home, "readSince", (after: number, limit: number) => history.slice(after, after + limit));
  const feed = new AppFeed({
    mode: "create", database: join(directory, "feed.sqlite"), home,
    binding: { owner: "owner", home: "chat", store: "changes" },
    store: new EventLog(join(directory, "changes.jsonl")), onError: assert.fail,
  });
  t.after(() => feed.close());
  return { feed, append, history };
}

test("only the explicitly selected chat on a bound feed can overlap the main chat", async t => {
  const { feed, append } = fixture(t, message(main), header(main), message(guide), header(guide));
  const plain = openRunView(scratch(t), feed);
  const combined = await openAppRunView(scratch(t), feed);
  const other = await openAppRunView(scratch(t), feed, { directBotId: "other" });
  for (const refused of [plain, combined, other]) {
    assert.ok(refused.error);
    refused.close();
  }
  const fake = Object.create(AppFeed.prototype);
  await assert.rejects(openAppRunView(scratch(t), fake, selected));
  for (const directBotId of ["", "alfred", "Guide", "guide-"]) {
    await assert.rejects(openAppRunView(scratch(t), feed, { directBotId }));
  }
  const state = scratch(t);
  const selection = { ...selected };
  const view = await openAppRunView(state, feed, selection);
  t.after(() => view.close());
  selection.directBotId = "other";
  const records = () => fs.readFileSync(join(state, "workbench", "runs.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  assert.equal(view.error, undefined);
  assert.deepEqual(records(), [main, guide]);
  append(header(stopped));
  assert.ok(view.refresh());
  assert.deepEqual(records(), [main, stopped]);
  append(message({ ...guide, id: "aa2222", botId: "other" }));
  assert.equal(view.refresh(), false);
  assert.deepEqual(records(), [main, stopped]);
});

test("admission alone does not invent a header and a stop before claim is scoped to the selected chat", async t => {
  const { feed, append } = fixture(t, message(guide));
  const state = scratch(t);
  const view = await openAppRunView(state, feed, selected);
  t.after(() => view.close());
  const text = () => fs.readFileSync(join(state, "workbench", "runs.jsonl"), "utf8");
  assert.equal(view.error, undefined);
  assert.equal(text(), "");
  append(message(main), header(main), header({ ...stopped, costUsd: 0 }));
  assert.ok(view.refresh());
  assert.deepEqual(text().trim().split("\n").map(line => JSON.parse(line)), [main, { ...stopped, costUsd: 0 }]);
});

for (const outcome of ["cancelled", "declined", "confirmed"] as const) {
  test("paired runner waiting and steering after a " + outcome + " card", async t => {
    for (const prompt of [question, confirmation("外部操作", ["Write?"])]) {
      const asked: Event = { id: 0, type: "question.asked", at, data: { ...card, questions: [prompt] } };
      const answers: Record<string, string> = {};
      if (outcome !== "cancelled") answers[prompt.question] = prompt.options[outcome === "confirmed" ? 0 : 1]!.label;
      const answered: Event = {
        id: 0, type: "question.answered", at, data: { ...card, answers, ...(outcome === "cancelled" && { cancelled: true }) },
      };
      const { feed, append } = fixture(t, message(main), header(main), asked, message(guide), header(guide), answered);
      const state = scratch(t);
      const view = await openAppRunView(state, feed, selected);
      t.after(() => view.close());
      assert.equal(view.error, undefined);
      const records = () => fs.readFileSync(join(state, "workbench", "runs.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(records(), [main, guide]);
      const waiting = { ...main, title: "Waiting for computer unit" };
      append(header(waiting));
      const confirmed = outcome === "confirmed";
      assert.equal(view.refresh(), confirmed);
      assert.deepEqual(records(), [confirmed ? waiting : main, guide]);
      append(message(main, "in", { id: "steer-" + main.id, clientId: "change", text: "Another path" }));
      assert.equal(view.refresh(), confirmed);
      assert.deepEqual(records(), [confirmed ? waiting : main, guide]);
    }
  });
}

test("paired replay rejects incomplete or contradictory public evidence before publication", async t => {
  const open = [message(main), header(main), ask];
  const claimed = [message(guide), header(guide)];
  const reply = message(guide, "out");
  const closed = [...claimed, reply, header(done)];
  const answer = { ...card, answers: { "Write?": "Yes" } };
  const cases: Event[][] = [
    [{ id: 0, at, type: "question.answered", data: answer },
      message(main, "in", { id: "steer-" + main.id, clientId: "early" })],
    [header(done)],
    [header({ ...done, title: "wake" })],
    [header({ ...done, kind: "subagent", parentRunId: main.id })],
    [message(guide, "in", { clientId: main.id })],
    [message(guide, "in", { runId: main.id, id: "in-" + main.id })],
    [message(guide, "in", { taskId: "ab2345" })],
    [message(guide, "in", { input: "voice" })],
    [message(guide, "in", { id: "in-" + main.id })],
    [message(guide), header({ ...guide, botId: undefined })],
    [message(guide), header({ ...guide, title: "Stale" })],
    [...claimed, header(guide)],
    [...claimed, header({ ...stopped, startedAt: "2025-01-01T00:00:00.000Z" })],
    [...claimed, header({ ...stopped, botId: "other" })],
    [...claimed, header({ ...stopped, title: "Wrong" })],
    [...claimed, header({ ...stopped, endedAt: undefined })],
    [...claimed, header({ ...stopped, costUsd: -1 })],
    [...claimed, { id: 0, at, type: "question.answered", data: { ...answer, botId: guide.botId } }],
    [...claimed, { id: 0, at, type: "question.answered", data: { ...answer, runId: guide.id } }],
    [...claimed, { id: 0, at, type: "question.answered", data: { ...answer, id: "stale" } }],
    [...claimed, { id: 0, at, type: "question.answered", data: { ...answer, answers: { "Write?": "Other" } } }],
    [...claimed, header({ ...stopped, id: main.id, botId: undefined, title: main.title })],
    [...claimed, ask],
    [...claimed, reply],
    [...claimed, message(guide, "out", { botId: undefined }), header(done)],
    [...claimed, message(guide, "out", { id: "out-" + main.id }), header(done)],
    [...claimed, reply, reply, header(done)],
    [...claimed, reply, header(stopped)],
    [...claimed, header(done)],
    [...closed, header(done)],
    [...closed, message(guide, "in", { clientId: "again" })],
    [...closed, message({ ...guide, id: "aa2222" }, "in", { clientId: guide.id })],
  ];
  for (const [index, events] of cases.entries()) {
    const { feed, history } = fixture(t, ...open, ...events);
    const state = scratch(t);
    const view = await openAppRunView(state, feed, selected);
    try {
      assert.ok(view.error, "Expected refusal for history " + index);
      assert.deepEqual(fs.readdirSync(join(state, "workbench")), []);
      assert.deepEqual(feed.readSince(0), history);
    } finally {
      view.close();
      feed.close();
    }
  }
});
