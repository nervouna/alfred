// How a model's copy of the owner's words is found in the owner's message. All texts are invented.

import assert from "node:assert/strict";
import { test } from "node:test";

import { findQuote, foldCodePoints } from "./quote.ts";
import { escapeTags } from "./read.ts";

test("a quote found as it stands is returned as it is, not folded", () => {
  assert.deepEqual(findQuote("不对，我说的是周五，不是周四。", "我说的是周五"), { text: "我说的是周五", folded: false });
});

test("half-width marks for the owner's full-width ones are found, and the owner's marks are returned", () => {
  const found = findQuote("我再问一遍：A、B、C 每个月各多少钱？给我数字。", "我再问一遍:A、B、C 每个月各多少钱?");
  assert.deepEqual(found, { text: "我再问一遍：A、B、C 每个月各多少钱？", folded: true });
});

test("full-width marks for the owner's half-width ones are found, and the owner's marks are returned", () => {
  assert.deepEqual(findQuote("no, I said Friday (not Thursday)!", "no， I said Friday （not Thursday）！"), { text: "no, I said Friday (not Thursday)!", folded: true });
});

test("a fold match must start and end between the owner's characters, so it never returns half of one", () => {
  assert.equal(findQuote("a ﬁle", "i"), undefined);
  assert.equal(findQuote("a ﬁle", "ile"), undefined);
  assert.deepEqual(findQuote("a ﬁle", "file"), { text: "ﬁle", folded: true });
});

test("a quote that differs in a word, or is blank, is not found", () => {
  assert.equal(findQuote("不对，我说的是周五，不是周四。", "不对,我说的是周六"), undefined);
  assert.equal(findQuote("不对，我说的是周五", ""), undefined);
  assert.equal(findQuote("不对，我说的是周五", "  "), undefined);
});

test("whitespace of the quote is collapsed, and that composes with the fold", () => {
  assert.deepEqual(findQuote("不是周四， 是周五。", "不是周四,\n 是周五"), { text: "不是周四， 是周五", folded: true });
  assert.deepEqual(findQuote("不是周四， 是周五。", "不是周四，\n  是周五。"), { text: "不是周四， 是周五。", folded: false });
});

test("a tag-like opening the model was shown defused is found, and the owner's own text is returned", () => {
  const message = "把 <new> 这个标签，原样写进去";
  assert.deepEqual(findQuote(message, "把 ‹new> 这个标签", escapeTags), { text: "把 <new> 这个标签", folded: false });
  assert.deepEqual(findQuote(message, "把 ‹new> 这个标签,", escapeTags), { text: "把 <new> 这个标签，", folded: true });
  assert.equal(findQuote(message, "把 ‹new> 这个标签,"), undefined, "without the escaper the defused text is not the owner's");
});

test("the fold maps each folded position back, over characters outside the basic plane too", () => {
  assert.equal(foldCodePoints("😀，ａ").text, "😀,a");
  assert.deepEqual(findQuote("😀，ａ好", "😀,a"), { text: "😀，ａ", folded: true });
});
