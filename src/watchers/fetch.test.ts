// The address rule and what is refused before any connection. No test makes a network call: a refusal happens before
// the socket is opened, and the resolver is injected.

import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchJson, isPublicAddress } from "./fetch.ts";

test("one address in each refused range is not public", () => {
  const refused4 = [
    "0.1.2.3",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.7",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
  ];
  for (const address of refused4) assert.equal(isPublicAddress(address, 4), false, address);
  const refused6 = ["::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "2001:db8::1", "2001::1", "2002:c000:204::1", "64:ff9b::808:808"];
  for (const address of refused6) assert.equal(isPublicAddress(address, 6), false, address);
});

test("an IPv4-mapped or 6to4 address is judged by the IPv4 inside it", () => {
  assert.equal(isPublicAddress("::ffff:127.0.0.1", 6), false);
  assert.equal(isPublicAddress("::ffff:10.0.0.1", 6), false);
  assert.equal(isPublicAddress("::ffff:7f00:1", 6), false);
  assert.equal(isPublicAddress("::ffff:808:808", 6), true);
  assert.equal(isPublicAddress("::ffff:8.8.8.8", 6), true);
  assert.equal(isPublicAddress("2002:7f00:1::1", 6), false);
});

test("public addresses pass, and what is not an address of its family does not", () => {
  assert.equal(isPublicAddress("8.8.8.8", 4), true);
  assert.equal(isPublicAddress("1.1.1.1", 4), true);
  assert.equal(isPublicAddress("172.32.0.1", 4), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111", 6), true);
  assert.equal(isPublicAddress("example.com", 4), false);
  assert.equal(isPublicAddress("8.8.8.8", 6), false);
});

/** A resolver that records the hosts asked, and answers `addresses`. */
function resolver(addresses: { address: string; family: number }[]) {
  const asked: string[] = [];
  return {
    asked,
    resolve: async (host: string) => {
      asked.push(host);
      return addresses;
    },
  };
}

test("fetchJson refuses before any connection: http, a user, another port, a literal private address", async () => {
  const r = resolver([{ address: "8.8.8.8", family: 4 }]);
  const refused: [string, RegExp][] = [
    ["http://example.com/x.json", /only https/],
    ["https://user@example.com/x.json", /user or password/],
    ["https://user:pw@example.com/x.json", /user or password/],
    ["https://example.com:8443/x.json", /only port 443/],
    ["https://127.0.0.1/x.json", /non-public/],
    ["https://[::1]/x.json", /non-public/],
    ["https://[::ffff:127.0.0.1]/x.json", /non-public/],
    ["https://2130706433/x.json", /non-public/],
    ["https://0x7f.1/x.json", /non-public/],
    ["not a url", /not a URL/],
  ];
  for (const [url, why] of refused) await assert.rejects(fetchJson(url, { resolve: r.resolve }), why, url);
  assert.deepEqual(r.asked, [], "nothing was resolved: the refusal came first");
});

test("a public-looking name that resolves inside is refused, and so is one with any non-public address", async () => {
  for (const addresses of [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }],
    [{ address: "::1", family: 6 }],
    [{ address: "::ffff:169.254.169.254", family: 6 }],
  ]) {
    const r = resolver(addresses);
    await assert.rejects(fetchJson("https://looks-public.example.com/x.json", { resolve: r.resolve, timeoutMs: 2000 }), /non-public address/);
    assert.deepEqual(r.asked, ["looks-public.example.com"]);
  }
});

test("a name that does not resolve fails with the reason", async () => {
  const failing = async () => {
    throw new Error("getaddrinfo ENOTFOUND nowhere.example.com");
  };
  await assert.rejects(fetchJson("https://nowhere.example.com/x.json", { resolve: failing, timeoutMs: 2000 }), /ENOTFOUND/);
  const none = async () => [];
  await assert.rejects(fetchJson("https://empty.example.com/x.json", { resolve: none, timeoutMs: 2000 }), /no address/);
});
