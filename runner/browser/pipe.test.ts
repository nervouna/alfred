import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { DevTools, DevToolsError, NulSplitter } from "./pipe.ts";

test("messages end at a NUL byte, whatever the chunks cut", () => {
  const splitter = new NulSplitter();
  const whole = Buffer.from('{"a":1}\0{"b":"é"}\0{"c":3}\0');
  const seen: string[] = [];
  // One byte at a time, which cuts the é in two.
  for (const byte of whole) seen.push(...splitter.push(Buffer.from([byte])));
  assert.deepEqual(seen, ['{"a":1}', '{"b":"é"}', '{"c":3}']);
  assert.deepEqual(new NulSplitter().push(whole), ['{"a":1}', '{"b":"é"}', '{"c":3}']);
  assert.deepEqual(splitter.push(Buffer.from("partial")), []);
});

test("a message is written with a NUL, answered by id, and an error answer rejects", async () => {
  const fromBrowser = new PassThrough();
  const toBrowser = new PassThrough();
  const dt = new DevTools(fromBrowser, toBrowser);
  const written: string[] = [];
  toBrowser.on("data", (chunk: Buffer) => written.push(chunk.toString()));
  const ok = dt.send("Page.enable", { x: 1 }, "session-1");
  const bad = dt.send("Nope.nope");
  await new Promise((resolve) => setImmediate(resolve));
  const sent = written.join("").split("\0").filter(Boolean).map((text) => JSON.parse(text));
  assert.deepEqual(sent[0], { id: 1, method: "Page.enable", params: { x: 1 }, sessionId: "session-1" });
  assert.deepEqual(sent[1], { id: 2, method: "Nope.nope", params: {} });
  fromBrowser.write('{"id":2,"error":{"code":-32601,"message":"not found"}}\0{"id":1,"result":{"ok":true}}\0');
  assert.deepEqual(await ok, { ok: true });
  await assert.rejects(bad, (err: Error) => err instanceof DevToolsError && /Nope.nope: not found/.test(err.message));
});

test("events reach their handlers with their session, and a handler that throws does not end the connection", async () => {
  const fromBrowser = new PassThrough();
  const dt = new DevTools(fromBrowser, new PassThrough());
  const got: unknown[] = [];
  dt.on("Page.loadEventFired", () => {
    throw new Error("a handler's own failure");
  });
  dt.on("Page.loadEventFired", (params, session) => got.push([params, session]));
  fromBrowser.write('{"method":"Page.loadEventFired","params":{"t":5},"sessionId":"s"}\0{"method":"Other"}\0');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(got, [[{ t: 5 }, "s"]]);
  assert.equal(dt.closed, false);
});

test("a call with no answer ends by its timeout, and the end of the pipe rejects what is waiting", async () => {
  const fromBrowser = new PassThrough();
  const dt = new DevTools(fromBrowser, new PassThrough());
  await assert.rejects(dt.send("Slow.call", {}, undefined, 30), /no answer in 30 ms/);
  const waiting = dt.send("Waits.forever", {}, undefined, 5000);
  const closed = new Promise<void>((resolve) => dt.onClose(() => resolve()));
  fromBrowser.end();
  await assert.rejects(waiting, /closed the DevTools pipe/);
  await closed;
  assert.equal(dt.closed, true);
  await assert.rejects(dt.send("After.close"), /pipe is closed/);
});

test("a message that never ends is refused, not collected", () => {
  const splitter = new NulSplitter();
  const chunk = Buffer.alloc(64 * 1024 * 1024, 0x61);
  splitter.push(chunk);
  assert.throws(() => {
    splitter.push(chunk);
    splitter.push(chunk);
  }, /too long/);
});
