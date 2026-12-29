import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { mock } from "node:test";

import { STATE_DIR } from "../../../store.ts";
import { openPairedCommands } from "../paired-commands.ts";

const { owner, command, point } = JSON.parse(readFileSync(0, "utf8"));
const home = await openPairedCommands({ directory: dirname(STATE_DIR), owner, mode: "resume" });
const server = createServer(home.handle);
server.listen(0, "127.0.0.1");
await once(server, "listening");

const interrupt = () => process.exit(37);
if (point === "before") mock.method(home.tasks, "create", interrupt);
if (point === "unpublished") mock.method(home.changes, "append", interrupt);
if (point === "between") mock.method(home.ideas, "accept", interrupt);
home.changes.subscribe(event => {
  if (point === "second" && event.type === "task.updated") mock.method(home.changes, "append", interrupt);
  if (point === "complete" && event.type === "idea.updated") interrupt();
});

const port = (server.address() as AddressInfo).port;
const response = await fetch("http://127.0.0.1:" + port + "/api/commands", {
  method: "POST", signal: AbortSignal.timeout(10_000), body: JSON.stringify(command),
  headers: { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" },
});
assert.fail("Writer answered before interruption: " + response.status);
