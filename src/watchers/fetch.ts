// Fetching a watcher's URL: https only, to public addresses only, no redirects, a bounded body and time. The address
// check is made on the addresses the connection is made to (the lookup the request uses is the one resolution), and
// on a literal IP host before the request, since Node does not call lookup for one. See docs/watchers.md.

import dns from "node:dns";
import https from "node:https";
import net from "node:net";

import { MAX_WATCHER_ERROR_CHARS } from "../api/schema.ts";

/** The most of a response body that is read. */
export const MAX_BODY_BYTES = 1_048_576;
/** The time the whole request may take. */
export const FETCH_TIMEOUT_MS = 20_000;

const blocked = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["2001::", 32],
  ["2002::", 16],
  ["64:ff9b::", 96],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

/**
 * Whether the address is one a watcher may connect to: not in a private, loopback, link-local, reserved, documentation,
 * multicast, translation or tunnelling range. An IPv4-mapped IPv6 address is judged by its IPv4 address. An address
 * that is not one is not public.
 */
export function isPublicAddress(address: string, family: 4 | 6 | "ipv4" | "ipv6"): boolean {
  const kind = family === 4 || family === "ipv4" ? "ipv4" : "ipv6";
  if (net.isIP(address) !== (kind === "ipv4" ? 4 : 6)) return false;
  if (kind === "ipv6") {
    // Written out, the mapped form is ::ffff:a.b.c.d or ::ffff:hhhh:hhhh; the URL parser gives it as the second.
    const host = new URL(`http://[${address}]`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = Number.parseInt(mapped[1] ?? "", 16);
      const low = Number.parseInt(mapped[2] ?? "", 16);
      return isPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, "ipv4");
    }
  }
  return !blocked.check(address, kind);
}

/** What resolves a host name to the addresses it has. */
export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

const resolveHost: Resolver = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

export interface FetchOptions {
  /** Resolves a host name; the system's by default. Tests inject one. */
  resolve?: Resolver;
  timeoutMs?: number;
  maxBytes?: number;
}

type LookupCallback = (err: Error | null, address?: string | dns.LookupAddress[], family?: number) => void;

/**
 * The `lookup` the request connects through: it resolves the host and refuses unless every address passes, then hands
 * the checked addresses to the connection, so the host is not resolved a second time.
 */
function pinnedLookup(resolve: Resolver) {
  return (hostname: string, options: dns.LookupOptions, callback: LookupCallback): void => {
    resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0) return callback(new Error(`${hostname} has no address`));
        const bad = addresses.find((entry) => !isPublicAddress(entry.address, entry.family === 6 ? 6 : 4));
        if (bad) return callback(new Error(`${hostname} resolves to a non-public address`));
        if (options.all) return callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })));
        const [first] = addresses;
        return callback(null, first?.address, first?.family);
      },
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))),
    );
  };
}

/** The URL's host as an address, when it is one. Brackets around an IPv6 literal are dropped. */
function literalAddress(hostname: string): string | undefined {
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) ? bare : undefined;
}

/**
 * GETs the URL and returns its body parsed as JSON, or throws an Error whose message is for the watcher's lastError
 * (at most 300 characters). Refused before any connection: a URL that is not https, has a user or password, or names a
 * port other than 443, and a host that is, or resolves to, a non-public address. A redirect is a failure, not followed.
 */
export async function fetchJson(url: string, options: FetchOptions = {}): Promise<unknown> {
  try {
    return await get(url, options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(message.slice(0, MAX_WATCHER_ERROR_CHARS));
  }
}

function get(rawUrl: string, { resolve = resolveHost, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_BODY_BYTES }: FetchOptions): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return Promise.reject(new Error("not a URL"));
  }
  if (url.protocol !== "https:") return Promise.reject(new Error("only https URLs are fetched"));
  if (url.username !== "" || url.password !== "") return Promise.reject(new Error("a URL with a user or password is not fetched"));
  if (url.port !== "" && url.port !== "443") return Promise.reject(new Error("only port 443 is fetched"));
  const literal = literalAddress(url.hostname);
  if (literal !== undefined && !isPublicAddress(literal, net.isIP(literal) === 4 ? 4 : 6)) {
    return Promise.reject(new Error("the host is a non-public address"));
  }
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const req = https.request(
      {
        protocol: "https:",
        hostname: literal ?? url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "Alfred-Watcher/1" },
        lookup: pinnedLookup(resolve) as net.LookupFunction,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          return finish(() => reject(new Error(`redirected (${status})`)));
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          return finish(() => reject(new Error(`the server answered ${status}`)));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            return finish(() => reject(new Error(`the response is over ${maxBytes} bytes`)));
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          finish(() => {
            try {
              resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
            } catch {
              reject(new Error("the response is not JSON"));
            }
          }),
        );
        res.on("error", (err) => finish(() => reject(err)));
        res.on("close", () => finish(() => reject(new Error("the connection closed early"))));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error(`no complete answer within ${timeoutMs / 1000} s`)));
    }, timeoutMs);
    req.on("error", (err) => finish(() => reject(err)));
    req.end();
  });
}
