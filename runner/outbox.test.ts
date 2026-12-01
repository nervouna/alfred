import assert from "node:assert/strict";
import { test } from "node:test";

import { Outbox } from "./outbox.ts";
import { MAX_REPORTED_JOBS, parseBatch } from "./protocol.ts";

test("more live jobs than one report may name are reported in several valid reports, first and in order", () => {
  const outbox = new Outbox(8 * 1024 * 1024);
  outbox.exit({ type: "exit", jobId: "done", code: 0, signal: null, durationMs: 1, stoppedBy: null, truncated: false });
  const ids = Array.from({ length: 2 * MAX_REPORTED_JOBS + 5 }, (_, i) => `j${i}`);
  outbox.report(ids);
  const reported: string[] = [];
  const kinds: string[] = [];
  for (let batch = outbox.next(); batch; batch = outbox.next()) {
    const parsed = parseBatch(JSON.parse(batch.body));
    assert.ok(parsed.ok, JSON.stringify(parsed));
    for (const event of batch.events) {
      kinds.push(event.type);
      if (event.type === "report") {
        assert.ok(event.jobIds.length <= MAX_REPORTED_JOBS);
        reported.push(...event.jobIds);
      }
    }
    outbox.acknowledged();
  }
  assert.deepEqual(reported, ids);
  assert.deepEqual(kinds, ["report", "report", "report", "exit"]);
});

test("no live job is still one empty report", () => {
  const outbox = new Outbox(1024);
  outbox.report([]);
  assert.deepEqual(outbox.next()?.events, [{ type: "report", jobIds: [] }]);
});
