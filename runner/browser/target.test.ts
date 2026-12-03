import assert from "node:assert/strict";
import { test } from "node:test";

import { PAGE_LIB } from "./page-lib.ts";
import { choose, normalize, pickMatches } from "./target.ts";

const items = [
  { role: "link", name: "Buy now" },
  { role: "button", name: "Buy" },
  { role: "button", name: "  buy   NOW  " },
  { role: "button", name: "Buy now and save" },
  { role: "textbox", name: "Search" },
  { role: "link", name: "Search results" },
];

test("white space and case do not count", () => {
  assert.equal(normalize("  Hello \n\t World  "), "hello world");
  assert.equal(normalize("ÄB"), "äb");
});

test("a name matches whole first, and only when none is whole, as a part", () => {
  assert.deepEqual(pickMatches(items, undefined, "buy"), [items[1]]);
  assert.deepEqual(pickMatches(items, undefined, "BUY   now"), [items[0], items[2]]);
  assert.deepEqual(pickMatches(items, undefined, "buy no"), [items[0], items[2], items[3]]);
  assert.deepEqual(pickMatches(items, undefined, "nothing"), []);
});

test("a role narrows the match before the name is tried", () => {
  assert.deepEqual(pickMatches(items, "link", "buy"), [items[0]]);
  assert.deepEqual(pickMatches(items, "LINK", "search"), [items[5]]);
  assert.deepEqual(pickMatches(items, "textbox", "search"), [items[4]]);
  assert.deepEqual(pickMatches(items, "checkbox", "search"), []);
});

test("without nth, one match is chosen and several are an error that lists up to 5", () => {
  assert.deepEqual(choose([items[1]], undefined, (item) => String(item?.name)), { item: items[1] });
  assert.deepEqual(choose([], undefined, () => ""), { error: "no visible element fits" });
  const many = Array.from({ length: 8 }, (_, i) => `link ${i}`);
  const choice = choose(many, undefined, (item) => item) as { error: string; candidates: string[] };
  assert.match(choice.error, /8 visible elements fit/);
  assert.deepEqual(choice.candidates, many.slice(0, 5));
});

test("nth picks from the matches in page order, counting from 0", () => {
  assert.deepEqual(choose(["a", "b", "c"], 0, (x) => x), { item: "a" });
  assert.deepEqual(choose(["a", "b", "c"], 2, (x) => x), { item: "c" });
  assert.match((choose(["a", "b", "c"], 3, (x) => x) as { error: string }).error, /out of range: 3 visible/);
  assert.match((choose([], 0, (x) => x) as { error: string }).error, /no visible element/);
});

test("the page library is valid JavaScript that defines every function it is called by", () => {
  const defined = new Function(`${PAGE_LIB}\nreturn typeof opClick + typeof opFill + typeof opSelect + typeof opExists + typeof opRead + typeof opScroll + typeof pickMatches + typeof choose;`)();
  assert.equal(defined, "function".repeat(8));
  assert.ok(!PAGE_LIB.includes(": any") && !PAGE_LIB.includes("declare "), "types were stripped");
});
