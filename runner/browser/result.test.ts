import assert from "node:assert/strict";
import { test } from "node:test";

import { cutText, describeFailure, fit, MAX_RESULT_BYTES, MAX_TEXT_BYTES, type Result } from "./result.ts";

const base = (text = "hello"): Result => ({
  url: "https://a.example/",
  status: 200,
  title: "A",
  text,
  textCut: false,
  elements: [],
  elementsCut: false,
  steps: [],
  refused: [],
  timedOut: false,
});

test("text under the limit is kept whole", () => {
  assert.deepEqual(cutText("héllo wörld"), { text: "héllo wörld", cut: false });
  const exact = "a".repeat(MAX_TEXT_BYTES);
  assert.deepEqual(cutText(exact), { text: exact, cut: false });
});

test("text over the limit is cut on a whole character, whatever its width", () => {
  for (const unit of ["a", "é", "中", "😀"]) {
    const text = unit.repeat(Math.ceil(MAX_TEXT_BYTES / Buffer.byteLength(unit)) + 1);
    const cut = cutText(text);
    assert.equal(cut.cut, true);
    assert.ok(Buffer.byteLength(cut.text) <= MAX_TEXT_BYTES, unit);
    assert.ok(MAX_TEXT_BYTES - Buffer.byteLength(cut.text) < Buffer.byteLength(unit), `${unit}: cut more than one character`);
    assert.ok(!cut.text.includes("�"), `${unit}: a character was split`);
    assert.equal(cut.text, unit.repeat(Array.from(cut.text).length));
  }
  // The byte after the limit is the middle of a character.
  const edge = `${"a".repeat(MAX_TEXT_BYTES - 1)}中`;
  assert.equal(cutText(edge).text, "a".repeat(MAX_TEXT_BYTES - 1));
  assert.equal(cutText("中中中", 4).text, "中");
  assert.equal(cutText("😀😀", 3).text, "");
});

const fakeShot = (sizes: Record<number, number | undefined>) => {
  const asked: number[] = [];
  const capture = async (quality: number) => {
    asked.push(quality);
    const size = sizes[quality];
    return size === undefined ? undefined : "x".repeat(size);
  };
  return { asked, capture };
};

test("a picture that fits is added at the first quality", async () => {
  const { asked, capture } = fakeShot({ 70: 1000 });
  const printed = await fit(base(), capture);
  const result = JSON.parse(printed);
  assert.equal(result.screenshot.length, 1000);
  assert.equal(result.screenshotLeftOut, undefined);
  assert.deepEqual(asked, [70]);
  assert.ok(printed.endsWith("}\n") && printed.indexOf("\n") === printed.length - 1, "one object and a newline");
});

test("the quality goes down until the whole fits, and the result never passes the limit", async () => {
  const limit = 10_000;
  const { asked, capture } = fakeShot({ 70: 50_000, 50: 20_000, 30: 9_000, 15: 4_000 });
  const printed = await fit(base(), capture, limit);
  assert.deepEqual(asked, [70, 50, 30]);
  assert.ok(Buffer.byteLength(printed) <= limit);
  assert.equal(JSON.parse(printed).screenshot.length, 9_000);
});

test("when no quality fits, the picture is left out and the result says why", async () => {
  const { asked, capture } = fakeShot({ 70: 50_000, 50: 40_000, 30: 30_000, 15: 20_000 });
  const result = JSON.parse(await fit(base(), capture, 10_000));
  assert.equal(result.screenshot, undefined);
  assert.match(result.screenshotLeftOut, /too large/);
  assert.deepEqual(asked, [70, 50, 30, 15]);
});

test("a picture that could not be taken is left out and says so; no capture means no mention", async () => {
  const failed = JSON.parse(await fit(base(), fakeShot({}).capture));
  assert.equal(failed.screenshot, undefined);
  assert.match(failed.screenshotLeftOut, /could not be taken/);
  const none = JSON.parse(await fit(base(), undefined));
  assert.equal("screenshot" in none, false);
  assert.equal("screenshotLeftOut" in none, false);
});

test("text whose escaped form passes the limit is shortened, and says it was cut", async () => {
  // Every control character prints as six bytes.
  const text = "\u0001".repeat(MAX_TEXT_BYTES);
  const printed = await fit(base(text), undefined, 100_000);
  assert.ok(Buffer.byteLength(printed) <= 100_000);
  const result = JSON.parse(printed);
  assert.equal(result.textCut, true);
  assert.ok(result.text.length > 0 && result.text.length < text.length);
});

test("the biggest allowed result, with a picture that has to be left out, stays under 900 KiB", async () => {
  const elements = Array.from({ length: 150 }, (_, i) => ({ role: "link", name: "\u0001".repeat(120), value: `${i}` }));
  const result = { ...base("\u0001".repeat(MAX_TEXT_BYTES)), elements };
  const printed = await fit(result, async () => "x".repeat(2_000_000));
  assert.ok(Buffer.byteLength(printed) <= MAX_RESULT_BYTES, `${Buffer.byteLength(printed)} bytes`);
  assert.match(JSON.parse(printed).screenshotLeftOut, /too large/);
});

test("a page's title, address, roles and names cannot make the result longer than the limit", async () => {
  const long = "\u0001".repeat(1_100_000);
  const result: Result = {
    ...base(long),
    url: `https://a.example/#${long}`,
    title: long,
    elements: Array.from({ length: 150 }, () => ({ role: long, name: long, value: long })),
    steps: [{ step: "click", ok: false, reason: long, candidates: [long, long, long, long, long] }],
    refused: Array.from({ length: 10 }, () => ({ kind: "frame", url: long, reason: "no" })),
  };
  const printed = await fit(result, undefined);
  assert.ok(Buffer.byteLength(printed) <= MAX_RESULT_BYTES, `${Buffer.byteLength(printed)} bytes`);
  const parsed = JSON.parse(printed);
  assert.equal(parsed.title.length, 1024);
  assert.equal(parsed.textCut, true);
  assert.equal(parsed.elementsCut, true);
  assert.ok(parsed.elements.length > 0);
});

test("a browser error name becomes one short line, and an unknown one is given as it is", () => {
  assert.equal(describeFailure("net::ERR_NAME_NOT_RESOLVED"), "the name does not resolve");
  assert.equal(describeFailure("net::ERR_CONNECTION_REFUSED"), "the connection was refused");
  assert.equal(describeFailure("net::ERR_CERT_AUTHORITY_INVALID"), "the certificate is not valid");
  assert.equal(describeFailure("net::ERR_SSL_PROTOCOL_ERROR"), "the secure connection failed");
  assert.equal(describeFailure("net::ERR_SOCKS_CONNECTION_FAILED"), "the connection failed");
  assert.equal(describeFailure("net::ERR_SOMETHING_NEW"), "net::ERR_SOMETHING_NEW");
  // Anything that is not an error name of the browser is not repeated.
  for (const odd of ["", "<script>alert(1)</script>", "net::ERR_" + "A".repeat(500), "line one\nline two"]) {
    const line = describeFailure(odd);
    assert.equal(line, "the page could not be loaded");
  }
});

test("the error is kept in the printed result when there is one, and is not there when there is none", async () => {
  const printed = JSON.parse(await fit({ ...base(""), status: 0, error: "the name does not resolve" }, undefined));
  assert.equal(printed.error, "the name does not resolve");
  assert.equal("error" in JSON.parse(await fit(base(), undefined)), false);
});
