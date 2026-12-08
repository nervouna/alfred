// deploy/mcp-servers.x.json is an example the owner copies into mcp-servers.json: it has to follow the format as it changes.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// store.ts reads this at import time.
process.env.ALFRED_STATE_DIR = path.join(os.tmpdir(), "alfred-external-x-test");
const { parseExternalServers } = await import("./external.ts");

const [x, ...rest] = parseExternalServers(JSON.parse(fs.readFileSync(new URL("../../deploy/mcp-servers.x.json", import.meta.url), "utf8")), {});

test("X's entry parses, is capped, and is signed in to as a public client", () => {
  assert.ok(x);
  assert.equal(rest.length, 0);
  assert.equal(x.name, "x");
  assert.ok(x.maxUsdPerRun && x.maxUsdPerMonth);
  assert.equal(x.oauth?.clientSecret, undefined);
  assert.ok(x.oauth?.scopes.includes("offline.access"), "without it there is no refresh token");
});

test("nothing others can see is done without a tap, and a scheduled run takes nothing away", () => {
  assert.ok(x);
  assert.deepEqual(Object.keys(x.confirm ?? {}).sort(), ["create_lists", "create_posts", "update_lists"]);
  assert.deepEqual(x.subagents, []);
  const writes = x.unattended.filter((t) => !t.startsWith("get_") && !t.startsWith("search_"));
  assert.deepEqual(writes.sort(), ["create_users_bookmark", "create_users_bookmark_folder"]);
});

test("every tool that returns a page has a ceiling, since X charges per result", () => {
  assert.ok(x);
  for (const tool of x.tools) {
    const spend = x.spend[tool];
    if (spend?.perResult && tool !== "get_posts_by_id") assert.ok(spend.maxArg, tool);
  }
});

test("the single-post tool always asks for the field X otherwise cuts, and no other tool widens its fields", () => {
  assert.ok(x);
  assert.deepEqual(x.include, { get_posts_by_id: { "tweet.fields": ["note_tweet"] } });
});
