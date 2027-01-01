import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

import { openCore } from "../core.ts";
import { openHistory } from "../history.ts";

const directory = process.argv[2]!;
const file = join(directory, "events.jsonl");
const history = openHistory(file, createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
const core = openCore({
  directory, history, snapshot: "a".repeat(64), apiKey: "synthetic-key",
  bots: new Map(), authorize: id => id === "dh3jq7", reserved: () => false,
  profile: () => ({ model: "gpt-6.3-astra", instructions: "Test", runCapMicros: 1_000_000 }),
  policy: {
    now: () => new Date("2026-12-26T04:25:00.000Z"),
    limits: () => ({ timeZone: "UTC", dayMicros: 2_000_000, monthMicros: 5_000_000 }),
  },
  async transport() {
    fs.writeFileSync(join(directory, "attempt"), "sent", { flag: "wx", mode: 0o600 });
    process.kill(process.pid, "SIGKILL");
    throw new Error("Unexpected return");
  },
}, true);

await core.admit({ type: "message.send", clientId: "fresh", text: "What changed?" }, "dh3jq7");
