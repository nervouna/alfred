import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const { database, request, authority } = JSON.parse(readFileSync(0, "utf8"));
const loaded: string[] = [];
const hooks = registerHooks({
  load(url, context, next) {
    loaded.push(url);
    return next(url, context);
  },
});
const { HomeQuestions } = await import("./index.ts");
const db = new DatabaseSync(database);
try {
  const home = new HomeQuestions(db, {
    deviceId: authority.deviceId,
    current: () => authority,
    authorizeApp: id => id === authority.deviceId,
  });
  const view = home.inspect(request);
  const events = home.api.events.readSince(0);
  assert.ok(loaded.some(url => url.endsWith("/agent/questions.ts")));
  for (const url of loaded) {
    assert.doesNotMatch(url, /claude-agent-sdk|@earendil-works|\/agent\/(handler|tools)\.ts|\/home\/(turn|pi|service)\//);
  }
  process.stdout.write(JSON.stringify({ view, events }));
} finally {
  db.close();
  hooks.deregister();
}
