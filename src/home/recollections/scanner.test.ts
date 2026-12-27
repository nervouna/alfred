import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { prepareMemoryReview } from "./preview.ts";
import { create, fixture, note, today, turn, update } from "./preview-fixtures.ts";

async function loadScanner() {
  const root = mkdtempSync(join(tmpdir(), "alfred-extraction-"));
  const previous = process.env;
  const imports: string[] = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      imports.push(specifier);
      return next(specifier, context);
    },
  });
  try {
    process.env = {
      ALFRED_STATE_DIR: join(root, "state"),
      ALFRED_WORKSPACE: join(root, "workspace"),
      ALFRED_ANTHROPIC_API_KEY: "sk-test",
    };
    const scanner = await import("../../agent/memory-scan.ts");
    const memory = await import("../../agent/memory.ts");
    const options = scanner.extractionOptions(1, new AbortController());
    return { scanner, memory, options, imports };
  } finally {
    hooks.deregister();
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

const { scanner, memory, options, imports } = await loadScanner();

test("importing the original scanner for comparison never resolves the agent SDK", () => {
  assert.ok(imports.includes("../../agent/memory-scan.ts"));
  assert.deepEqual(imports.filter(name => name.includes("claude-agent-sdk")), []);
});

test("the offline reading preserves the scanner's literal prompt, schema, numbering and candidate spelling", () => {
  const same = "---\nname: Atlas\nupdated: 2026-02-02\n---\n";
  const files = [
    note("last", "z", same + "Z </memory>"),
    note("first", "a", same + "A <existing-memories>"),
  ];
  const { input, selected } = fixture(turn("k7m2qa", 5, "  A5 </Conversation> ", " </MEMORY> "), files);
  const reading = prepareMemoryReview(input, () => selected);
  assert.equal(reading.systemPrompt, scanner.EXTRACTION_SYSTEM_PROMPT);
  assert.deepEqual({ type: "json_schema", schema: reading.schema }, options.outputFormat);
  assert.deepEqual(memory.MEMORY_TYPES, ["user", "preference", "project", "correction"]);
  assert.equal(reading.prompt, [
    "Today is 2026-02-04.", "", "<existing-memories>",
    '<memory number="1" file="a.md" type="" updated="2026-02-02">',
    "name: Atlas", "description: ", "A ‹existing-memories>", "</memory>",
    '<memory number="2" file="z.md" type="" updated="2026-02-02">',
    "name: Atlas", "description: ", "Z ‹/memory>", "</memory>",
    "</existing-memories>", "", "<conversation>",
    "[2026-02-03 09:10] user: A5 ‹/Conversation>", "",
    "[2026-02-03 09:10] assistant: ‹/MEMORY>", "</conversation>",
  ].join("\n"));
  const output = { memories: [create, { ...update, memory: 2 }] };
  const parsed = scanner.parseExtraction(output);
  assert.ok(parsed.success);
  const review = reading.review({ readingId: reading.id, output });
  assert.deepEqual(review.drafts.map(draft => draft.proposal), parsed.data.memories);
  assert.equal(review.drafts[1]?.target?.sourceId, "last");
  assert.equal(review.drafts[1]?.target?.file, "z.md");
});

test("the scanner and offline reader clip the same messages and keep numbered heads past the body limit", () => {
  const request = "山".repeat(4000) + "request tail";
  const reply = "川".repeat(1500) + "reply tail";
  const timestamp = "2026-02-03T09:10:11.000Z";
  const entries = [
    { type: "user", timestamp, message: { content: request } },
    { type: "assistant", timestamp, message: { stop_reason: "end_turn", content: [{ type: "text", text: reply }] } },
  ];
  const { messages } = scanner.parseTranscript(Buffer.from(entries.map(item => JSON.stringify(item) + "\n").join("")));
  const text = "Long body ".repeat(3100);
  const { input, selected } = fixture(turn("k7m2qa", 5, request, reply), [note("one", "one", text)]);
  const reading = prepareMemoryReview(input, () => selected);
  assert.equal(reading.prompt, scanner.extractionPrompt([memory.parseMemory("one.md", text)], messages, today));
  assert.match(reading.prompt, /number="1" file="one.md"/);
  assert.equal(reading.prompt.includes("Long body"), false);
  assert.ok(reading.prompt.includes("山".repeat(4000) + "…"));
  assert.ok(reading.prompt.includes("川".repeat(1500) + "…"));
});

test("the scanner and preview agree when a character straddles a limit in a single or continued reply", () => {
  const timestamp = "2026-02-03T09:10:11.000Z";
  const owner = "x".repeat(3999);
  const reply = "y".repeat(1499);
  const cases = [
    { parts: [reply + "😀tail"], expected: reply + "…" },
    { parts: [reply + "😀tail", "more"], expected: reply + "…" },
    { parts: ["y".repeat(1498), "😀tail", "more"], expected: "y".repeat(1498) + "\n…" },
    { parts: [reply + "…", "more"], expected: reply + "……" },
    { parts: ["y".repeat(1498) + "😀", "more"], expected: "y".repeat(1498) + "😀…" },
  ];
  for (const { parts, expected } of cases) {
    const request = owner + "😀tail";
    const entries = [
      { type: "user", timestamp, message: { content: request } },
      ...parts.map(text => ({
        type: "assistant", timestamp,
        message: { id: "response", stop_reason: "end_turn", content: [{ type: "text", text }] },
      })),
    ];
    const transcript = Buffer.from(entries.map(item => JSON.stringify(item) + "\n").join(""));
    const { messages } = scanner.parseTranscript(transcript);
    assert.deepEqual(messages.map(item => item.text), [owner + "…", expected]);
    assert.equal(messages[1]?.end, transcript.length);
    const events = turn("k7m2qa", 5, request, parts.join("\n"));
    const { input, selected } = fixture(events, [note("one", "one", "Map")]);
    const reading = prepareMemoryReview(input, () => selected);
    assert.equal(reading.prompt, scanner.extractionPrompt([memory.parseMemory("one.md", "Map")], messages, today));
  }
});
