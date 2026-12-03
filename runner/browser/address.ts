// Which addresses a page may be sent to. "Public" means an address that is not
// loopback, private, link-local, unique-local, shared (100.64.0.0/10),
// unspecified, multicast or reserved, in any of the forms an IPv4 address can
// take inside an IPv6 one. Anything this module cannot read is not public.

import dns from "node:dns/promises";
import net from "node:net";

/** The hosts of X: its documents are never opened in the browser (#239 allows only the official API there). */
const X_HOSTS = ["x.com", "twitter.com"];

export function isXHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return X_HOSTS.some((x) => host === x || host.endsWith(`.${x}`));
}

/** The four bytes of an IPv4 address in dotted form, or undefined. */
function parseV4(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    bytes.push(n);
  }
  return bytes;
}

/** The sixteen bytes of an IPv6 address (brackets and a zone are not accepted), or undefined. */
function parseV6(text: string): number[] | undefined {
  if (!net.isIPv6(text)) return undefined;
  let head = text;
  let tail: number[] = [];
  const dotted = text.lastIndexOf(":") + 1;
  if (text.includes(".")) {
    const v4 = parseV4(text.slice(dotted));
    if (!v4) return undefined;
    head = `${text.slice(0, dotted)}0:0`;
    tail = v4;
  }
  const sides = head.split("::");
  if (sides.length > 2) return undefined;
  const groups = (side: string): number[] => (side === "" ? [] : side.split(":").map((g) => parseInt(g, 16)));
  const left = groups(sides[0] as string);
  const right = groups(sides[1] ?? "");
  const missing = 8 - left.length - right.length;
  if (sides.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = sides.length === 1 ? left : [...left, ...new Array<number>(missing).fill(0), ...right];
  const bytes = all.flatMap((g) => [g >> 8, g & 255]);
  if (tail.length > 0) bytes.splice(12, 4, ...tail);
  return bytes;
}

function publicV4(b: number[]): boolean {
  const [a, c, d] = b as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && c >= 64 && c <= 127) return false;
  if (a === 169 && c === 254) return false;
  if (a === 172 && c >= 16 && c <= 31) return false;
  if (a === 192 && c === 168) return false;
  if (a === 192 && c === 0 && (d === 0 || d === 2)) return false;
  if (a === 198 && (c === 18 || c === 19)) return false;
  if (a === 198 && c === 51 && d === 100) return false;
  if (a === 203 && c === 0 && d === 113) return false;
  return true;
}

function publicV6(b: number[]): boolean {
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d, which holds :: and ::1) and NAT64.
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return publicV4(b.slice(12));
  if (zeros(0, 12)) return publicV4(b.slice(12));
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return publicV4(b.slice(12));
  // 6to4 carries the IPv4 address in bytes 2 to 5.
  if (b[0] === 0x20 && b[1] === 0x02) return publicV4(b.slice(2, 6));
  // Only global unicast (2000::/3) can be public, minus Teredo and documentation.
  if (((b[0] as number) & 0xe0) !== 0x20) return false;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return false;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false;
  return true;
}

/** `ip` is a literal as a URL's host or a socket's address gives it: IPv6 may be in brackets. */
export function isPublicIp(ip: string): boolean {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const v4 = parseV4(bare);
  if (v4) return publicV4(v4);
  const v6 = parseV6(bare.split("%")[0] as string);
  return v6 ? publicV6(v6) : false;
}

/** Resolves a name to the addresses it has; throws when it has none. */
export type Resolver = (hostname: string) => Promise<string[]>;

export const systemResolver: Resolver = async (hostname) => (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export interface Rules {
  resolve: Resolver;
  /** `host:port` pairs, for a check on loopback: addresses that count as public. Empty in the installed program. */
  testPublic: ReadonlySet<string>;
}

/** `mixed`: a name with both kinds of address. `unknown`: it does not resolve. */
export type Verdict = "public" | "local" | "mixed" | "unknown";

function portOf(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/**
 * Where the host of `url` is. A name is looked up and is `public` or `local` only when
 * all of its addresses are.
 */
export async function classify(url: URL, rules: Rules): Promise<Verdict> {
  const host = url.hostname.replace(/\.+$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return "local";
  const literal = net.isIP(host.replace(/^\[|\]$/g, "")) !== 0;
  if (literal) {
    const bare = host.replace(/^\[|\]$/g, "");
    if (rules.testPublic.has(`${bare}:${portOf(url)}`)) return "public";
    return isPublicIp(bare) ? "public" : "local";
  }
  let addresses: string[];
  try {
    addresses = await rules.resolve(host);
  } catch {
    return "unknown";
  }
  if (addresses.length === 0) return "unknown";
  const publics = addresses.filter((address) => isPublicIp(address)).length;
  return publics === addresses.length ? "public" : publics === 0 ? "local" : "mixed";
}

/** For an address the browser connected to, as DevTools reports it. */
export function connectedPublic(address: string, port: number | undefined, rules: Rules): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  return rules.testPublic.has(`${bare}:${port}`) || isPublicIp(bare);
}
