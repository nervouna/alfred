import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { SPOKEN_TEXT_LIMIT, languageOf, spokenText } from "./spoken-text.ts";

interface Case {
  markdown: string;
  text: string | null;
}

const cases = JSON.parse(fs.readFileSync(new URL("../fixtures/speech/spoken-text.json", import.meta.url), "utf8")) as Case[];

test("the fixture has the cases the contract needs", () => {
  assert.ok(cases.length >= 12);
  const mixed = cases.filter((c) => c.text !== null && /\p{Script=Han}/u.test(c.text) && /[A-Za-z]{3}/.test(c.text));
  assert.ok(mixed.length >= 3);
  assert.ok(cases.some((c) => c.text === null));
});

cases.forEach((item, index) => {
  test(`the text read for fixture case ${index} is the app's`, () => {
    assert.equal(spokenText(item.markdown), item.text, JSON.stringify(item.markdown.slice(0, 80)));
  });
});

test("the limit is the app's", () => {
  assert.equal(SPOKEN_TEXT_LIMIT, 2000);
});

test("the language is Chinese unless the text is English", () => {
  assert.equal(languageOf("今天天气很好"), "chinese");
  assert.equal(languageOf("The weather is nice today."), "english");
  assert.equal(languageOf("Das Wetter ist heute schön."), "chinese");
});
