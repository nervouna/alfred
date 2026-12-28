import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("the registered route exercise validates and checks both operations without loading the agent SDK", async (t) => {
  const loaded: string[] = [];
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { withRoutes } = await import("./harness.ts");
  await withRoutes(async (h) => {
    await assert.rejects(h.owner.exec([""]), /the program is empty/);
    assert.ok((await h.owner.exec(h.program.local)).includes("\nlocal\n"));
    h.withdraw();
    const refusal = "Refused: this bot has no computer grant (the owner may have withdrawn it). Nothing was sent.";
    assert.equal(await h.owner.exec(h.program.local), refusal);
    assert.equal(await h.owner.browse("local"), refusal);
    assert.deepEqual(h.counts(), { starts: 1, hits: [1, 0, 0], denied: 2, refused: 0 });
    assert.equal(h.records().length, 1);
  });
  assert.ok(loaded.some((url) => url.endsWith("/computers/calls.ts")));
  assert.deepEqual(loaded.filter((url) => url.includes("claude-agent-sdk")), []);
});
