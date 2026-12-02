import assert from "node:assert/strict";
import { test } from "node:test";

import { LineSplitter, MAX_HOST_LINE_BYTES, encode, parseFromHost, parseToHost } from "./frames.ts";
import type { FromHost, JobFrame, ToHost } from "./frames.ts";

function lineOf(frame: ToHost | FromHost): string {
  return encode(frame).toString().slice(0, -1);
}

test("every frame survives encode and parse, and an encoded frame is one line", () => {
  const job: JobFrame = { type: "job", argv: ["cat", "a b", "\n\"quoted\""], cwd: "/var/lib/work", home: "/var/lib/work", stdin: Buffer.from("in\n") };
  for (const frame of [job, { type: "stop" } as const]) {
    const text = encode(frame).toString();
    assert.equal(text.indexOf("\n"), text.length - 1);
    assert.deepEqual(parseToHost(lineOf(frame)), frame);
  }
  const noStdin: JobFrame = { type: "job", argv: ["true"], cwd: "/", home: "/" };
  assert.deepEqual(parseToHost(lineOf(noStdin)), noStdin);
  for (const frame of [
    { type: "started" },
    { type: "out", stream: "stderr", data: Buffer.from([0, 255, 10, 13]) },
    { type: "exit", code: 3, signal: null },
    { type: "exit", code: null, signal: "SIGKILL" },
  ] as FromHost[]) {
    assert.deepEqual(parseFromHost(lineOf(frame)), frame);
  }
});

test("the host refuses what is not a job or a stop", () => {
  const good = { type: "job", argv: ["true"], cwd: "/w", home: "/w" };
  assert.ok(parseToHost(JSON.stringify(good)));
  const bad: unknown[] = [
    "not json",
    [],
    null,
    { ...good, argv: [] },
    { ...good, argv: [""] },
    { ...good, argv: [1] },
    { ...good, argv: ["a\0b"] },
    { ...good, argv: new Array(257).fill("x") },
    { ...good, cwd: "relative" },
    { ...good, cwd: "/a\0b" },
    { ...good, home: undefined },
    { ...good, stdin: "not base64!" },
    { ...good, stdin: Buffer.alloc(1024 * 1024 + 1).toString("base64") },
    { ...good, extra: 1 },
    { type: "stop", extra: 1 },
    { type: "other" },
  ];
  for (const value of bad) assert.equal(parseToHost(typeof value === "string" ? value : JSON.stringify(value)), undefined, JSON.stringify(value)?.slice(0, 60));
  assert.ok(parseToHost(JSON.stringify({ ...good, stdin: Buffer.alloc(1024 * 1024).toString("base64") })));
});

test("the executor refuses what is not a frame of the host", () => {
  const bad: unknown[] = [
    "nope",
    { type: "started", extra: true },
    { type: "out", stream: "stdin", data: "" },
    { type: "out", stream: "stdout", data: "***" },
    { type: "out", stream: "stdout" },
    { type: "exit", code: 0, signal: "SIGTERM" },
    { type: "exit", code: null, signal: null },
    { type: "exit", code: 1.5, signal: null },
    { type: "exit", code: null, signal: "sigkill" },
    { type: "job" },
  ];
  for (const value of bad) assert.equal(parseFromHost(typeof value === "string" ? value : JSON.stringify(value)), undefined, JSON.stringify(value));
});

test("a line that arrives in pieces is joined, and several in one chunk are split", () => {
  const splitter = new LineSplitter(100);
  assert.deepEqual(splitter.push(Buffer.from('{"a"')), []);
  assert.deepEqual(splitter.push(Buffer.from(":1}\n{")), [{ line: '{"a":1}' }]);
  assert.deepEqual(splitter.push(Buffer.from('"b":2}\n\n"c"\n')), [{ line: '{"b":2}' }, { line: "" }, { line: '"c"' }]);
});

test("a multi-byte character cut by a chunk boundary is not damaged", () => {
  const splitter = new LineSplitter(100);
  const bytes = Buffer.from("héllo 世界\n");
  const pieces = [...splitter.push(bytes.subarray(0, 2)), ...splitter.push(bytes.subarray(2, 9)), ...splitter.push(bytes.subarray(9))];
  assert.deepEqual(pieces, [{ line: "héllo 世界" }]);
});

test("an over-long line is reported once and skipped to its newline, and the next line is read", () => {
  const splitter = new LineSplitter(10);
  const pieces = [
    ...splitter.push(Buffer.from("0123456789")),
    ...splitter.push(Buffer.from("abc")),
    ...splitter.push(Buffer.from("defgh")),
    ...splitter.push(Buffer.from("tail\nnext\n")),
  ];
  assert.deepEqual(pieces, [{ oversize: true }, { line: "next" }]);
  assert.deepEqual(new LineSplitter(10).push(Buffer.from("way too long for the limit\nok\n")), [{ oversize: true }, { line: "ok" }]);
  assert.deepEqual(new LineSplitter(3).push(Buffer.from("abc\n")), [{ line: "abc" }], "a line of exactly the limit fits");
  assert.ok(MAX_HOST_LINE_BYTES > 64 * 1024, "the host's output frames fit");
});
