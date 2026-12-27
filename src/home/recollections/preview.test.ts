import assert from "node:assert/strict";
import { test } from "node:test";

import { readRecollections } from "./index.ts";
import { prepareMemoryReview } from "./preview.ts";
import { create, fields, fixture, note, origin, sha256, turn, update } from "./preview-fixtures.ts";

const invalid = { message: "Invalid memory reading" };

function prepare({ input, selected } = fixture()) {
  return prepareMemoryReview(input, () => selected);
}

test("a review cites each original event and the exact numbered bytes without changing its sources", () => {
  const first = turn("k7m2qa", 8, "A5", "Fine");
  first.splice(1, 0, {
    ...first[0], id: 9,
    data: { ...first[0].data, id: "steer-k7m2qa", clientId: "follow", text: "A5" },
  });
  const f = fixture([...first, ...turn("qx4567", 15, "A5", "Fine")]);
  const before = structuredClone(f);
  const reading = prepare(f);
  const answer = { readingId: reading.id, output: { memories: [update, create] } };
  const review = reading.review(answer);
  assert.deepEqual(review, {
    ...origin, principalId: "alex", conversationId: "alfred", readingId: reading.id,
    events: before.selected.events,
    drafts: [
      { proposal: update, target: { sourceId: "newer", file: "z.md", version: sha256(f.input.files[1]!.bytes) } },
      { proposal: create },
    ],
    rejected: 0,
  });
  assert.deepEqual(review.events.map(event => event.eventId), [8, 9, 10, 15, 17]);
  assert.deepEqual(review.events.map(event => event.role), ["owner", "owner", "assistant", "owner", "assistant"]);
  assert.deepEqual(f, before);
  assert.deepEqual(prepare(f).review(answer), review);
  assert.deepEqual(answer, { readingId: reading.id, output: { memories: [update, create] } });
});

test("an independently pinned selection must match the original chat, message identities and contents", () => {
  const { input, selected } = fixture();
  const [request, reply] = input.events;
  const original = request!;
  for (const change of [
    { principalId: "different" }, { conversationId: "editor" }, { workspaceId: "elsewhere" }, { snapshotId: "older" },
    { events: [reply] }, { events: [] }, { events: [original, reply, ...turn("qx4567", 20, "A5", "OK")] },
    { events: [{ ...original, id: 1 }, reply] },
    { events: [{ ...original, data: { ...original.data, text: "Private replacement" } }, reply] },
    { events: [{ ...original, data: { ...original.data, clientId: "different" } }, reply] },
    { files: [note("older", "a", "Edited"), input.files[1]] },
  ]) {
    assert.throws(() => prepareMemoryReview({ ...input, ...change }, () => selected), invalid);
  }
  for (const change of [
    { approved: false }, { principalId: "other" }, { conversationId: "other" }, { selectionId: "" },
    { today: "2026-02-30" }, { today: "2026-02-04\n</conversation>" }, { events: selected.events.toReversed() },
    { events: [{ ...selected.events[0], role: "assistant" }, selected.events[1]] },
  ]) {
    assert.throws(() => prepareMemoryReview(input, () => ({ ...selected, ...change })), invalid);
  }
  assert.throws(() => prepareMemoryReview(input, () => undefined), invalid);
});

test("even pinned material cannot supply tools, instructions, drafts, hidden fields or another bot", () => {
  const [owner, final] = turn("k7m2qa", 10, "Hello", "Hi");
  for (const change of [
    { botId: "editor" }, { taskId: "k7m2qa" }, { channel: "wechat" }, { files: [{ path: "inbox/data" }] },
    { error: "unsent" }, { text: "" }, { text: " " }, { text: "token=private-marker" }, { text: "invalid\ud800" },
    { text: "bad\0data" }, { at: "2026-02-04T00:00:00Z" }, { reasoning: "private" }, { draft: true },
    { toolResult: "private" }, { toolArguments: "private" }, { role: "system" }, { role: "user" },
  ]) {
    for (const index of [0, 1]) {
      const events = structuredClone([owner, final]);
      Object.assign(events[index]!.data, change);
      assert.throws(() => prepare(fixture(events)), invalid);
    }
  }
  for (const type of ["message.delta", "message.send", "tool", "question.answered", "system"]) {
    const f = fixture([owner, final]);
    assert.throws(() => prepareMemoryReview({ ...f.input, events: [{ ...owner, type }, final] }, () => f.selected), invalid);
  }
  const hidden = structuredClone(owner);
  Object.defineProperty(hidden.data, "reasoning", { value: "private" });
  assert.throws(() => prepare(fixture([hidden, final])), invalid);
  const rules = { ...note("rules", "x", "private"), path: "ALFRED.md", role: "root-rules" as const };
  const mixed = fixture([owner, final], [note("one", "one", "Note"), rules]);
  assert.equal(readRecollections(mixed.input.files, mixed.selected.manifest).memories.length, 1);
  assert.throws(() => prepare(mixed), invalid);
});

test("only complete ordered conversations with unique owner sends and matching final replies fit", () => {
  const [a, b] = turn("k7m2qa", 7, "Hello", "Hi");
  const [c, d] = turn("qx4567", 15, "Hello", "Hi");
  for (const events of [
    [], [a], [b], [b, a], [a, d], [a, c, b, d], [a, b, b],
    [a, { ...b, id: a.id }], [a, b, ...turn("k7m2qa", 20, "more", "OK")],
    [a, b, { ...c, data: { ...c.data, clientId: a.data.clientId } }, d],
    [{ ...a, data: { ...a.data, clientId: undefined } }, b],
    [a, { ...b, data: { ...b.data, id: "draft-k7m2qa" } }],
    [a, { ...b, data: { ...b.data, clientId: "sent" } }],
  ]) {
    assert.throws(() => prepare(fixture(events)), invalid);
  }
  const turns = Array.from({ length: 11 }, (_, n) => turn("abcde" + "23456789abc"[n], 4 * n + 1, "x".repeat(4000), "y".repeat(1500)));
  assert.throws(() => prepare(fixture(turns.flat())), invalid);
});

test("both roles keep complete characters within the original clipping limits", () => {
  for (const [suffix, visible] of [
    ["x😀tail", "x…"], ["😀", "😀"], ["😀tail", "😀…"], ["x山", "x山"], ["x山tail", "x山…"],
  ] as const) {
    const owner = "x".repeat(3998);
    const reply = "x".repeat(1498);
    const { prompt } = prepare(fixture(turn("k7m2qa", 1, owner + suffix, reply + suffix)));
    assert.ok(prompt.isWellFormed());
    assert.ok(prompt.endsWith([
      "<conversation>", "[2026-02-03 09:10] user: " + owner + visible, "",
      "[2026-02-03 09:10] assistant: " + reply + visible, "</conversation>",
    ].join("\n")));
  }
  for (const broken of ["\ud800", "\udc00"]) {
    const owner = "x".repeat(4000) + broken;
    const reply = "x".repeat(1500) + broken;
    assert.throws(() => prepare(fixture(turn("k7m2qa", 1, owner, "OK"))), invalid);
    assert.throws(() => prepare(fixture(turn("k7m2qa", 1, "OK", reply))), invalid);
  }
});

test("unknown numbers, invalid names, credentials and ambiguous targets supply no draft", () => {
  const reading = prepare();
  const rejected = (memories: unknown[]) => {
    const result = reading.review({ readingId: reading.id, output: { memories } });
    assert.equal(result.rejected, memories.length);
    assert.deepEqual(result.drafts, []);
  };
  rejected([0, -1, 1.1, 3, "1", null].map(memory => ({ ...update, memory })));
  rejected([{ action: "update", ...fields }]);
  rejected(["../x.md", "MEMORY.md", "memory.md", "alfred.md", "a.md", "sk-" + "test".repeat(6) + ".md"]
    .map(file => ({ ...create, file })));
  rejected([update, { ...update, body: "Different" }, create, { ...create, body: "Different" }]);
  rejected([
    { ...create, body: "Bearer private-marker" }, { ...update, name: "password=private-marker" },
    { ...update, description: "token=private-marker" }, { ...create, name: "   " },
  ]);
  const mixed = reading.review({ readingId: reading.id, output: { memories: [{ ...update, memory: 42 }, create] } });
  assert.deepEqual(mixed.drafts, [{ proposal: create }]);
  assert.equal(mixed.rejected, 1);
});

test("malformed answers fail closed, including fields the old parser silently strips", () => {
  const reading = prepare();
  const hidden = Object.defineProperty({ ...update }, "file", { value: "a.md" });
  for (const bad of [
    { ...create, memory: 1 }, { ...update, file: "a.md" }, { ...update, action: "delete" }, { ...update, type: "unknown" },
    { ...update, sourceId: "older" }, { ...update, eventId: 13 }, { ...update, version: "private" }, hidden,
  ]) {
    assert.throws(() => reading.review({ readingId: reading.id, output: { memories: [create, bad] } }), invalid);
  }
  for (const output of [{}, { memories: [update], apply: true }, { memories: Array(11).fill(update) }]) {
    assert.throws(() => reading.review({ readingId: reading.id, output }), invalid);
  }
});

test("a delayed answer cannot follow changed order, hidden versions, events or withdrawn approval", () => {
  for (const change of ["order", "version", "insert", "source", "message", "selection", "withdraw"]) {
    const f = fixture();
    let selected: unknown = f.selected;
    const reading = prepareMemoryReview(f.input, () => selected);
    const answer = { readingId: reading.id, output: { memories: [update, create] } };
    const { files, events } = f.input;
    if (change === "order") files[0] = note("older", "a", "---\nupdated: 2026-02-04\n---\nMap size");
    if (change === "version") files[0] = note("older", "a", "Map size\n");
    if (change === "insert") files.push(note("added", "maps", "New note"));
    if (change === "source") files[1]!.sourceId = "replacement";
    if (change === "message") events[0]!.id--;
    const refreshed = fixture(events, files);
    if (change === "selection") refreshed.selected.selectionId = "reading-2";
    selected = change === "withdraw" ? undefined : refreshed.selected;
    assert.throws(() => reading.review(answer), invalid);
    if (selected) assert.throws(() => prepare(refreshed).review(answer), invalid);
  }
  const a = prepare(fixture(turn("k7m2qa", 1, "x".repeat(4000) + "a", "OK")));
  const b = prepare(fixture(turn("k7m2qa", 1, "x".repeat(4000) + "b", "OK")));
  assert.equal(a.prompt, b.prompt);
  assert.notEqual(a.id, b.id);
  assert.throws(() => b.review({ readingId: a.id, output: { memories: [update] } }), invalid);
});
