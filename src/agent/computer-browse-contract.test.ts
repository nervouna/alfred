// The server's mirror of the browser program's request and result (computer-browse-tool.ts) against the program's own
// code (runner/browser/). The server never imports from runner/ (its image holds none); this test does, so that a change
// of one side that the other does not follow fails here.

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_ELEMENTS } from "../../runner/browser/page-lib.ts";
import { DEFAULT_DEADLINE_MS, MAX_DEADLINE_MS, MAX_REQUEST_BYTES, MAX_STEPS, MAX_WAIT_MS, MIN_DEADLINE_MS, parseRequest, RequestError } from "../../runner/browser/request.ts";
import { cutText, fit, MAX_REFUSED, MAX_RESULT_BYTES, MAX_TEXT_BYTES, type Result } from "../../runner/browser/result.ts";

process.env.ALFRED_STATE_DIR ??= "/tmp/alf-contract-state";
const { BROWSE_LIMITS, browseRequest, browseResultSchema, browseShape } = await import("./computer-browse-tool.ts");
const { z } = await import("zod");

const requestSchema = z.strictObject(browseShape);

test("the limits are the program's", () => {
  assert.equal(BROWSE_LIMITS.maxRequestBytes, MAX_REQUEST_BYTES);
  assert.equal(BROWSE_LIMITS.maxSteps, MAX_STEPS);
  assert.equal(BROWSE_LIMITS.maxWaitMs, MAX_WAIT_MS);
  assert.equal(BROWSE_LIMITS.minDeadlineSec * 1000, MIN_DEADLINE_MS);
  assert.equal(BROWSE_LIMITS.maxDeadlineSec * 1000, MAX_DEADLINE_MS);
  assert.equal(BROWSE_LIMITS.defaultDeadlineSec * 1000, DEFAULT_DEADLINE_MS);
  assert.equal(BROWSE_LIMITS.maxTextBytes, MAX_TEXT_BYTES);
  assert.equal(BROWSE_LIMITS.maxResultBytes, MAX_RESULT_BYTES);
  assert.equal(BROWSE_LIMITS.maxRefused, MAX_REFUSED);
  assert.equal(BROWSE_LIMITS.maxElements, MAX_ELEMENTS);
});

const base = { computer: "c", url: "https://a.example/" };

/** The program takes the request that the server builds, and reads in it what the server meant. */
test("a request with every field goes through the server's schema and the program's parser alike", () => {
  const input = requestSchema.parse({
    ...base,
    url: "http://a.example:8080/p?q=1#f",
    steps: [
      { click: { role: "button", name: "Go", nth: 1 } },
      { click: { css: "#go", nth: 0 } },
      { fill: { name: "Search" }, value: "cats \"and\" dogs\n" },
      { select: { role: "combobox", name: "Size" }, value: "Large" },
      { press: "Tab" },
      { waitFor: { css: ".done" } },
      { waitMs: MAX_WAIT_MS },
      { scroll: "end" },
    ],
    screenshot: "full",
    viewport: "phone",
    images: false,
    deadlineSec: 90,
  });
  const parsed = parseRequest(browseRequest(input));
  assert.equal(parsed.url, "http://a.example:8080/p?q=1#f");
  assert.deepEqual(parsed.steps, input.steps);
  assert.equal(parsed.screenshot, "full");
  assert.equal(parsed.viewport, "phone");
  assert.equal(parsed.images, false);
  assert.equal(parsed.deadlineMs, 90_000);
  // A request that names only the page: the server states every default itself, and the program reads the same.
  const plain = parseRequest(browseRequest(requestSchema.parse(base)));
  assert.deepEqual(plain, { url: "https://a.example/", steps: [], screenshot: "none", viewport: "desktop", images: true, deadlineMs: DEFAULT_DEADLINE_MS });
});

/** Each limit: what the program takes at the edge the server takes, and what it refuses one past the edge, the server refuses. */
test("the edges of every field agree: both take the longest and both refuse one more", () => {
  const long = (n: number) => "a".repeat(n);
  const cases: [string, (n: number) => Record<string, unknown>, number][] = [
    ["url length", (n) => ({ url: `https://a.example/${long(n - 18)}` }), 2048],
    ["css length", (n) => ({ steps: [{ click: { css: long(n) } }] }), 500],
    ["name length", (n) => ({ steps: [{ click: { name: long(n) } }] }), 500],
    ["role length", (n) => ({ steps: [{ click: { role: long(n), name: "x" } }] }), 40],
    ["nth", (n) => ({ steps: [{ click: { css: "a", nth: n } }] }), 1000],
    ["waitMs", (n) => ({ steps: [{ waitMs: n }] }), MAX_WAIT_MS],
    ["step count", (n) => ({ steps: Array.from({ length: n }, () => ({ scroll: "down" })) }), MAX_STEPS],
    ["deadline", (n) => ({ deadlineSec: n }), 90],
  ];
  for (const [what, make, edge] of cases) {
    for (const [n, ok] of [[edge, true], [edge + 1, false]] as const) {
      const serverOk = requestSchema.safeParse({ ...base, ...make(n) }).success;
      let programOk = true;
      try {
        // The server's own text for it when it takes it; the same request in its plain form when it does not.
        const input = { url: "https://a.example/", steps: [], screenshot: "none", viewport: "desktop", images: true, deadlineMs: 45_000, ...make(n) } as Record<string, unknown>;
        if ("deadlineSec" in input) input.deadlineMs = (input.deadlineSec as number) * 1000;
        delete input.deadlineSec;
        parseRequest(JSON.stringify(input));
      } catch (err) {
        if (!(err instanceof RequestError)) throw err;
        programOk = false;
      }
      assert.equal(serverOk, ok, `${what} ${n}: the server`);
      assert.equal(programOk, ok, `${what} ${n}: the program`);
    }
  }
  assert.equal(requestSchema.safeParse({ ...base, deadlineSec: 5 }).success, true);
  assert.equal(requestSchema.safeParse({ ...base, deadlineSec: 4 }).success, false);
  assert.throws(() => parseRequest(JSON.stringify({ url: "https://a.example/", deadlineMs: 4999 })), RequestError);
  // Strictness: an unknown key is refused by both, at the top and inside a step and a target.
  for (const extra of [{ cookies: "x" }, { steps: [{ click: { css: "a" }, extra: 1 }] }, { steps: [{ click: { css: "a", extra: 1 } }] }]) {
    assert.equal(requestSchema.safeParse({ ...base, ...extra }).success, false);
    assert.throws(() => parseRequest(JSON.stringify({ url: "https://a.example/", ...extra })), RequestError);
  }
});

/** A result as the program prints it, with every field it can print at its largest, read by the server's schema. */
test("the program's largest result, printed by the program, is read whole by the server", async () => {
  const words = "w".repeat(2000);
  const result: Result = {
    url: `https://a.example/${"u".repeat(6000)}`,
    status: 200,
    title: "t".repeat(3000),
    text: cutText("é".repeat(MAX_TEXT_BYTES)).text,
    textCut: false,
    elements: Array.from({ length: MAX_ELEMENTS }, (_, i) => ({ role: i % 2 ? "link" : "textbox", name: words, ...(i % 3 ? { value: words } : {}), ...(i % 5 ? { disabled: true as const } : {}) })),
    elementsCut: false,
    steps: Array.from({ length: MAX_STEPS }, (_, i) => ({ step: "waitFor", ok: i % 2 === 0, ...(i % 2 ? { reason: words, candidates: [words, words, words, words, words] } : {}) })),
    refused: Array.from({ length: MAX_REFUSED }, () => ({ kind: "navigation", url: words, reason: "only http and https documents are opened" })),
    timedOut: true,
    error: "the name does not resolve",
  };
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40_000, 7)]).toString("base64");
  const printed = await fit(result, async () => jpeg);
  assert.ok(Buffer.byteLength(printed) <= MAX_RESULT_BYTES);
  const read = browseResultSchema.parse(JSON.parse(printed));
  assert.equal(read.elements.length > 0, true);
  assert.equal(read.error, "the name does not resolve");
  assert.equal(read.timedOut, true);
  assert.equal(read.refused.length, MAX_REFUSED);
  assert.equal(read.steps.length, MAX_STEPS);
  // The program cut what a page made too long to the limits the server holds it to.
  assert.ok(Buffer.byteLength(read.title) <= 1024 && Buffer.byteLength(read.url) <= 4096);
  assert.ok(read.elements.every((e) => Buffer.byteLength(e.name) <= 600));
  // The same with a picture that fits, and with one that is left out.
  assert.equal(browseResultSchema.parse(JSON.parse(await fit({ ...result, text: "short", elements: [], steps: [], refused: [] }, async () => jpeg))).screenshot, jpeg);
  const without = browseResultSchema.parse(JSON.parse(await fit({ ...result, text: "short", elements: [], steps: [], refused: [] }, async () => undefined)));
  assert.equal(without.screenshot, undefined);
  assert.equal(without.screenshotLeftOut, "the picture could not be taken");
});

test("a result that is smaller and plainer is read as well, and a field the program added is dropped", async () => {
  const plain: Result = { url: "https://a.example/", status: 404, title: "", text: "", textCut: false, elements: [], elementsCut: false, steps: [], refused: [], timedOut: false };
  const printed = JSON.parse(await fit(plain, undefined)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(browseResultSchema.parse(printed)).sort(), Object.keys(plain).sort());
  assert.equal("newField" in browseResultSchema.parse({ ...printed, newField: "x" }), false);
});
