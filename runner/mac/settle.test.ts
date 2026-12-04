// The wait before the browser program: the fake clock is advanced by the fake sleep, so no real timer runs.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { LIMIT_MS, POLL_MS, QUIET_MS, networkState, readNetwork, settle } from "./settle.ts";

/** A clock and a sleep that moves it, with the network's readings in order (the last one repeats). */
function fake(readings: (string | undefined)[]) {
  let clock = 1000;
  let index = 0;
  const reads: number[] = [];
  return {
    read: () => {
      reads.push(clock);
      const value = readings[Math.min(index, readings.length - 1)];
      index += 1;
      return value;
    },
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    reads,
  };
}

test("a network that does not change settles after the quiet window, from the start", async () => {
  const clock = fake(["a"]);
  const outcome = await settle({ read: clock.read, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(outcome, { settled: true, waitedMs: QUIET_MS });
});

test("a change restarts the quiet window, and the wait ends when the network has been quiet for it", async () => {
  // Changes at the first and the fifth poll; the window is counted from the last one.
  const readings = ["a", "b", "b", "b", "b", "c", ...Array(200).fill("c")];
  const clock = fake(readings);
  const outcome = await settle({ read: clock.read, now: clock.now, sleep: clock.sleep });
  assert.equal(outcome.settled, true);
  assert.equal(outcome.waitedMs, 5 * POLL_MS + QUIET_MS);
});

test("a network that never settles is left at the limit, and the wait does not go past it", async () => {
  let n = 0;
  const clock = fake([]);
  const outcome = await settle({ read: () => `r${(n += 1)}`, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(outcome, { settled: false, waitedMs: LIMIT_MS });
});

test("the limit is not passed even when a poll would be longer than what is left", async () => {
  const clock = fake([]);
  const outcome = await settle({ read: () => `r${Math.random()}`, now: clock.now, sleep: clock.sleep, pollMs: 4000, limitMs: 5000 });
  assert.deepEqual(outcome, { settled: false, waitedMs: 5000 });
});

test("a reading that cannot be made is no change: the wait still settles", async () => {
  // The first reading is a change of the network; after it nothing can be read, which is no change.
  const clock = fake(["a", undefined]);
  const outcome = await settle({ read: clock.read, now: clock.now, sleep: clock.sleep });
  assert.deepEqual(outcome, { settled: true, waitedMs: QUIET_MS });
});

test("the wait never reads faster than the poll interval and asks the clock for every poll", async () => {
  const clock = fake(["a"]);
  await settle({ read: clock.read, now: clock.now, sleep: clock.sleep });
  assert.ok(clock.reads.length >= 2);
  for (let i = 1; i < clock.reads.length; i += 1) assert.ok((clock.reads[i] as number) - (clock.reads[i - 1] as number) <= POLL_MS);
});

test("the defaults are a 1.5 s quiet window and a 6 s limit", () => {
  assert.equal(QUIET_MS, 1500);
  assert.equal(LIMIT_MS, 6000);
});

// --- The network as the files show it ----------------------------------------------------------

test("a route's counters are no change, and its flags are", () => {
  const before = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t00000000\t0102A8C0\t0003\t2\t17\t100\t00000000\t0\t0\t0";
  const counted = before.replace("\t2\t17\t", "\t9\t400\t");
  const flagged = before.replace("\t0003\t", "\t0001\t");
  const metric = before.replace("\t100\t", "\t200\t");
  assert.equal(networkState("/proc/net/route", counted), networkState("/proc/net/route", before));
  assert.notEqual(networkState("/proc/net/route", flagged), networkState("/proc/net/route", before));
  assert.notEqual(networkState("/proc/net/route", metric), networkState("/proc/net/route", before));
});

test("an IPv6 route's counters are no change, and its address and metric are", () => {
  const line = "20010db8000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000003 00000009 00200000 eth0";
  const counted = line.replace("00000003 00000009", "00000044 00000912");
  const other = line.replace("20010db8", "20010db9");
  const metric = line.replace("00000400", "00000500");
  assert.equal(networkState("/proc/net/ipv6_route", counted), networkState("/proc/net/ipv6_route", line));
  assert.notEqual(networkState("/proc/net/ipv6_route", other), networkState("/proc/net/ipv6_route", line));
  assert.notEqual(networkState("/proc/net/ipv6_route", metric), networkState("/proc/net/ipv6_route", line));
});

test("an address leaving its tentative state is a change", () => {
  const tentative = "fe800000000000000000000000000001 02 40 20 80 eth0";
  const preferred = "fe800000000000000000000000000001 02 40 20 00 eth0";
  assert.notEqual(networkState("/proc/net/if_inet6", tentative), networkState("/proc/net/if_inet6", preferred));
});

test("a file that cannot be read adds nothing, and nothing readable is no reading", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "settle-")));
  try {
    const present = path.join(dir, "route");
    fs.writeFileSync(present, "header\neth0 0 0 0 1 2 3 4 5 6 7\n");
    const missing = path.join(dir, "absent");
    const both = readNetwork([present, missing]);
    assert.ok(both !== undefined);
    assert.equal(readNetwork([present, missing]), both, "an unreadable file is the same reading every time");
    assert.equal(readNetwork([missing]), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
