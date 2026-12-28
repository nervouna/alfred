import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("the metered reader uses the original preview and shared transport without activating the scanner or services", async t => {
  const loaded: string[] = [];
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  await import("./metered.ts");
  assert.ok(loaded.some(url => url.endsWith("/recollections/preview.ts")));
  assert.ok(loaded.some(url => url.endsWith("/providers/metered.ts")));
  for (const url of loaded) {
    assert.doesNotMatch(url, /claude-agent-sdk|src\/(store|events|runs|daily|agent\/(handler|config|memory|memory-scan|memory-edit|scan-runs)|tasks\/[^/]+)\.ts/);
  }
});
