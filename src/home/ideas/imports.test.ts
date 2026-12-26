import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("a clean import of the idea reader loads no agent SDK, service, stores, scheduler or task runner", async t => {
  const loaded: string[] = [];
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  await import("./index.ts");
  assert.ok(loaded.some(url => url.endsWith("/ideas/format.ts")));
  for (const url of loaded) {
    assert.doesNotMatch(url, /claude-agent-sdk|src\/(store|events|runs|agent\/handler|ideas\/(generate|store|schedule)|tasks\/store)\.ts/);
  }
});
