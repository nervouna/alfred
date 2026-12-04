// The wait before the browser program starts, in the job image (alfred-browse, runner/mac/alfred-browse): a job's
// VM gets its addresses and routes a few seconds after it starts, and a browser that starts earlier ends the requests
// it has in flight with ERR_NETWORK_CHANGED. The wait ends once the network has not changed for QUIET_MS, and at
// LIMIT_MS in all; then the program goes on with what there is. It prints nothing.

import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** The network has not changed for this long: the wait ends. */
export const QUIET_MS = 1500;
/** The most the wait takes in all. */
export const LIMIT_MS = 6000;
/** How often the network is read. */
export const POLL_MS = 100;

/** The files that say what addresses and routes the job has. */
export const NETWORK_FILES = ["/proc/net/if_inet6", "/proc/net/route", "/proc/net/ipv6_route"] as const;

/** The columns that are counters (a route's reference count and use count): they move with each packet, so they are no change. */
const COUNTER_COLUMNS: Readonly<Record<string, readonly number[]>> = {
  // Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
  "/proc/net/route": [4, 5],
  // dest plen src splen nexthop metric refcnt use flags iface
  "/proc/net/ipv6_route": [6, 7],
};

/** A file's text with its counters dropped: what the file says about the network, not how much it has carried. */
export function networkState(file: string, text: string): string {
  const counters = COUNTER_COLUMNS[file];
  if (counters === undefined) return text;
  const isRoute = file === "/proc/net/route";
  return text
    .split("\n")
    .map((line, index) => {
      // /proc/net/route has a header line; /proc/net/ipv6_route has none.
      if (isRoute && index === 0) return line;
      return line
        .split(/\s+/)
        .filter((_, column) => !counters.includes(column))
        .join(" ");
    })
    .join("\n");
}

/**
 * The network as the files show it now, or undefined when none of them can be read. A file that cannot be read adds
 * nothing, so it is no change; the others are compared with the counters dropped.
 */
export function readNetwork(
  files: readonly string[] = NETWORK_FILES,
  readFile: (file: string) => string = (file) => fs.readFileSync(file, "utf8"),
): string | undefined {
  let any = false;
  const parts = files.map((file) => {
    try {
      const text = readFile(file);
      any = true;
      return `${file}\n${networkState(file, text)}`;
    } catch {
      return `${file}\n`;
    }
  });
  return any ? parts.join("\n") : undefined;
}

export interface SettleOptions {
  /** The network now; undefined when it could not be read, which is no change. */
  read: () => string | undefined;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  quietMs?: number;
  limitMs?: number;
  pollMs?: number;
}

export interface SettleOutcome {
  /** True when the network was quiet for the whole quiet window; false when the limit ended the wait. */
  settled: boolean;
  waitedMs: number;
}

/** Waits until the network has not changed for the quiet window, or until the limit, whichever comes first. */
export async function settle(options: SettleOptions): Promise<SettleOutcome> {
  const quietMs = options.quietMs ?? QUIET_MS;
  const limitMs = options.limitMs ?? LIMIT_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  const start = options.now();
  let last = options.read();
  let quietSince = start;
  for (;;) {
    const at = options.now();
    if (at - quietSince >= quietMs) return { settled: true, waitedMs: at - start };
    if (at - start >= limitMs) return { settled: false, waitedMs: at - start };
    await options.sleep(Math.max(0, Math.min(pollMs, quietSince + quietMs - at, start + limitMs - at)));
    const reading = options.read();
    if (reading !== undefined && reading !== last) {
      last = reading;
      quietSince = options.now();
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await settle({
    read: () => readNetwork(),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}
