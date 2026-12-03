import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_REQUEST_BYTES, parseRequest, RequestError } from "./request.ts";

const parse = (value: unknown) => parseRequest(JSON.stringify(value));
const refuses = (value: unknown, pattern: RegExp) => assert.throws(() => parse(value), (err: Error) => err instanceof RequestError && pattern.test(err.message), JSON.stringify(value).slice(0, 80));

test("a request with only a url gets the defaults", () => {
  assert.deepEqual(parse({ url: "https://example.com/a?b=1" }), {
    url: "https://example.com/a?b=1",
    steps: [],
    screenshot: "viewport",
    viewport: "desktop",
    images: true,
    deadlineMs: 45_000,
  });
});

test("every step form is accepted, and a target is a role and name, or a css selector, with an optional nth", () => {
  const steps = [
    { click: { name: "Buy" } },
    { click: { role: "button", name: "Buy", nth: 1 } },
    { click: { css: "#go", nth: 0 } },
    { fill: { role: "textbox", name: "Search" }, value: "cats" },
    { fill: { name: "Search" }, value: "" },
    { select: { name: "Size" }, value: "Large" },
    { press: "Enter" },
    { press: "Escape" },
    { press: "Tab" },
    { waitFor: { name: "Done" } },
    { waitMs: 5000 },
    { waitMs: 0 },
    { scroll: "down" },
    { scroll: "end" },
  ];
  assert.deepEqual(parse({ url: "http://localhost:8080/", steps }).steps, steps);
});

test("an unknown key is an error, at every level", () => {
  refuses({ url: "https://a.example/", extra: 1 }, /unknown key "extra"/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "x" }, extra: 1 }] }, /steps\[0\]: unknown key "extra"/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "x", extra: 1 } }] }, /unknown key "extra"/);
  refuses({ url: "https://a.example/", steps: [{ click: { css: "a", name: "x" } }] }, /unknown key "name"/);
  refuses({ url: "https://a.example/", steps: [{ press: "Enter", value: "x" }] }, /unknown key "value"/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "x" }, press: "Enter" }] }, /exactly one of/);
});

test("the limits of every field hold", () => {
  refuses({ url: "https://a.example/", steps: Array.from({ length: 21 }, () => ({ press: "Tab" })) }, /more than 20/);
  assert.equal(parse({ url: "https://a.example/", steps: Array.from({ length: 20 }, () => ({ press: "Tab" })) }).steps.length, 20);
  refuses({ url: "https://a.example/", steps: [{ waitMs: 5001 }] }, /waitMs/);
  refuses({ url: "https://a.example/", steps: [{ waitMs: -1 }] }, /waitMs/);
  refuses({ url: "https://a.example/", steps: [{ waitMs: 1.5 }] }, /waitMs/);
  refuses({ url: "https://a.example/", steps: [{ press: "Space" }] }, /press/);
  refuses({ url: "https://a.example/", steps: [{ scroll: "up" }] }, /scroll/);
  refuses({ url: "https://a.example/", steps: [{ fill: { name: "x" } }] }, /value must be a string/);
  refuses({ url: "https://a.example/", steps: [{ select: { name: "x" }, value: "" }] }, /must not be empty/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "" } }] }, /name/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "   " } }] }, /blank/);
  refuses({ url: "https://a.example/", steps: [{ click: { role: "button" } }] }, /needs a "name"/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "x", nth: -1 } }] }, /nth/);
  refuses({ url: "https://a.example/", steps: [{ click: { name: "x", nth: "1" } }] }, /nth/);
  refuses({ url: "https://a.example/", steps: "click" }, /steps must be an array/);
  refuses({ url: "https://a.example/", screenshot: "all" }, /screenshot/);
  refuses({ url: "https://a.example/", viewport: "tablet" }, /viewport/);
  refuses({ url: "https://a.example/", images: "no" }, /images/);
  refuses({ url: "https://a.example/", deadlineMs: 4999 }, /deadlineMs/);
  refuses({ url: "https://a.example/", deadlineMs: 90_001 }, /deadlineMs/);
  assert.equal(parse({ url: "https://a.example/", deadlineMs: 5000 }).deadlineMs, 5000);
  assert.equal(parse({ url: "https://a.example/", deadlineMs: 90_000 }).deadlineMs, 90_000);
});

test("the url must be http or https, without credentials", () => {
  for (const url of ["file:///etc/passwd", "data:text/html,hi", "blob:https://a.example/x", "chrome://settings", "view-source:https://a.example/", "javascript:alert(1)", "ftp://a.example/", "about:blank", "a.example", "", 5, null]) {
    refuses({ url }, /url/);
  }
  refuses({ url: "https://user:pw@a.example/" }, /credentials/);
  refuses({ url: "https://user@a.example/" }, /credentials/);
  refuses({ url: `https://a.example/${"x".repeat(2100)}` }, /longer/);
  refuses({}, /url/);
});

test("the request is JSON, an object, and at most 16 KiB", () => {
  for (const text of ["", "not json", "[]", "null", "5", '"x"']) assert.throws(() => parseRequest(text), RequestError);
  const big = JSON.stringify({ url: "https://a.example/", steps: [{ fill: { name: "x" }, value: "é".repeat(MAX_REQUEST_BYTES / 2) }] });
  assert.ok(Buffer.byteLength(big) > MAX_REQUEST_BYTES);
  assert.throws(() => parseRequest(big), /longer than 16384 bytes/);
});

test("an error is one line and does not repeat what it was given", () => {
  const secret = "s3cr3t-value-".repeat(10);
  try {
    parse({ url: "https://a.example/", [secret]: 1 });
    assert.fail("no error");
  } catch (err) {
    assert.ok(!(err as Error).message.includes("\n"));
    assert.ok(!(err as Error).message.includes(secret));
  }
});
