import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("the ask authority imports the common format without a tool server, handler or agent SDK", async (t) => {
  const loaded: string[] = [];
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  await import("./index.ts");
  assert.ok(loaded.some((url) => url.endsWith("/agent/ask-format.ts")));
  for (const url of loaded) assert.doesNotMatch(url, /claude-agent-sdk|src\/agent\/(handler|tools|bot-ask-tool)\.ts/);
});
