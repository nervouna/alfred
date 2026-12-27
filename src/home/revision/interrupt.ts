import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { mock } from "node:test";

import { JobHub } from "../../computers/hub.ts";
import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { STATE_DIR } from "../../store.ts";
import { policy } from "../turn/fixtures.ts";
import { TurnHome } from "../turn/index.ts";
import { piRuntime } from "../turn/pi.ts";
import { openRevision } from "./index.ts";

const { approved, token } = JSON.parse(readFileSync(0, "utf8"));
const directory = dirname(STATE_DIR);
const home = new TurnHome({
  directory, token, policy, runCapMicros: 20_000,
  computer: { id: "offline", unlocked: () => false, hub: new JobHub() },
  runtime: piRuntime(async () => assert.fail("Unexpected model call")),
});
const revision = openRevision({ directory, home, events: new EventLog(), approved, current: () => approved });
const queued = await revision.documents.revise(approved.command);
assert.ok(queued.ok);
mock.method(Versions.prototype, "commit", () => process.exit(37));
await revision.apply(queued.body.runId);
assert.fail("Expected interruption");
