import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("an observation cannot reach the configured engine, handlers, stores, tasks, memory or daily clock", async t => {
  const loaded: string[] = [];
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  await import("./index.ts");
  assert.ok(loaded.some(url => url.endsWith("/friction/format.ts")));
  assert.ok(loaded.some(url => url.endsWith("/friction/read.ts")));
  for (const url of loaded) {
    assert.doesNotMatch(url, /claude-agent-sdk|src\/(store|events|runs|daily|agent\/(handler|config|memory|friction-tools)|(?:friction|ideas)\/(generate|schedule|store)|tasks\/[^/]+)\.ts/);
  }
});
