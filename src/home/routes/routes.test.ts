import assert from "node:assert/strict";
import { test } from "node:test";

import { withRoutes } from "./harness.ts";

function expectMarker(text: string, marker: string, code = 0) {
  assert.ok(text.startsWith(`exit code ${code} | stopped by: nothing | output truncated: no |`));
  assert.ok(text.endsWith(`\nstdout (${marker.length} bytes):\n${marker}\nstderr: empty`));
}

test("only the granted computer runs the fixed program and a lost route needs a fresh request", async (t) => {
  await withRoutes(async (h) => {
    const { local, domestic, overseas } = h.program;
    const { exec } = h.owner;
    const check = (starts: number, hits: number[], denied = 0, refused = 0) => {
      assert.deepEqual(h.counts(), { starts, hits, denied, refused });
    };

    assert.ok((await exec(local, { computer: "other" })).includes("no such computer"));
    check(0, [0, 0, 0], 1);
    expectMarker(await exec(local), "local");
    check(1, [1, 0, 0], 1);
    expectMarker(await exec(domestic), "domestic");
    check(2, [1, 1, 0], 1);
    expectMarker(await exec(overseas), "overseas");
    check(3, [1, 1, 1], 1);

    h.sites.overseas.available = false;
    const failed = await exec(overseas);
    expectMarker(failed, "unavailable", 1);
    check(4, [1, 1, 2], 1);
    expectMarker(await exec(local), "local");
    check(5, [2, 1, 2], 1);

    h.sites.overseas.available = true;
    expectMarker(await exec(domestic), "domestic");
    check(6, [2, 2, 2], 1);
    assert.equal(h.records()[3]?.exitCode, 1);
    expectMarker(await exec(overseas), "overseas");
    check(7, [2, 2, 3], 1);

    const stop = new AbortController();
    const closed = Promise.withResolvers<void>();
    h.sites.domestic.respond = (_req, res) => {
      res.once("close", closed.resolve);
      stop.abort();
    };
    const cancelled = await exec(domestic, { signal: stop.signal });
    assert.ok(/^signal SIG(TERM|KILL) \| stopped by: cancel/.test(cancelled));
    assert.equal(h.records().at(-1)?.stoppedBy, "cancel");
    assert.equal(h.records().at(-1)?.stdoutBytes, 0);
    await h.until(closed.promise);
    check(8, [2, 3, 3], 1);

    assert.ok((await exec([...local, "extra"])).startsWith("exit code 126 "));
    assert.ok((await exec(local, { cwd: "." })).startsWith("exit code 126 "));
    check(8, [2, 3, 3], 1, 2);
    h.disableObserve();
    assert.ok((await exec(local)).includes("the observe profile is not enforced"));
    check(8, [2, 3, 3], 1, 3);
    h.enableObserve();

    assert.ok((await h.other.exec(local)).includes("no computer grant"));
    check(8, [2, 3, 3], 2, 3);
    h.withdraw();
    assert.ok((await exec(local)).includes("no computer grant"));
    check(8, [2, 3, 3], 3, 3);
    assert.deepEqual(h.records().map((record) => record.exitCode), [0, 0, 0, 1, 0, 0, 0, null, 126, 126, 126]);
    t.diagnostic(JSON.stringify(h.counts()));
  });
});

test("one job reaches all three targets and never retries a dropped connection", async (t) => {
  await withRoutes(async (h) => {
    const { domestic, overseas } = h.sites;
    const all = [...h.program.local, new URL(domestic.origin).port, new URL(overseas.origin).port];
    const { exec } = h.owner;
    expectMarker(await exec(all), "local domestic overseas");
    assert.deepEqual(h.counts(), { starts: 1, hits: [1, 1, 1], denied: 0, refused: 0 });

    const healthy = overseas.respond;
    let dropped = 0;
    overseas.respond = (req) => {
      dropped++;
      overseas.respond = healthy;
      req.socket.destroy();
    };
    expectMarker(await exec(all), "local domestic unavailable", 1);
    assert.equal(dropped, 1);
    assert.deepEqual(h.counts(), { starts: 2, hits: [2, 2, 2], denied: 0, refused: 0 });
    assert.deepEqual(h.records().map((record) => record.exitCode), [0, 1]);

    expectMarker(await exec(all), "local domestic overseas");
    assert.deepEqual(h.counts(), { starts: 3, hits: [3, 3, 3], denied: 0, refused: 0 });
    assert.deepEqual(h.records().map((record) => record.exitCode), [0, 1, 0]);
    t.diagnostic(JSON.stringify({ ...h.counts(), dropped }));
  });
});
