import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { BotStore } from "../../bots/store.ts";
import { EventLog } from "../../events.ts";
import { HomeAsks } from "./index.ts";

assert.ok(parentPort);
const { file, bots, events, current, request, action, now } = workerData;
const db = new DatabaseSync(file, { timeout: 5000 });
const asks = new HomeAsks(db, {
  bots: () => new BotStore({ file: bots, events: new EventLog(events) }),
  current: () => current,
  now: () => now,
});
parentPort.postMessage("ready");
await once(parentPort, "message");
const result = action === "propose" ? asks.propose(request) : asks.claim(request);
db.close();
parentPort.postMessage(result);
