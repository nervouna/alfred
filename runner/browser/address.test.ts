import assert from "node:assert/strict";
import { test } from "node:test";

import { classify, connectedPublic, isPublicIp, isXHost, type Resolver } from "./address.ts";

test("public IPv4 addresses are public, and every reserved range is not", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "192.169.0.1", "169.253.1.1", "11.0.0.1", "223.255.255.255"]) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of [
    "127.0.0.1", "127.255.255.255", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.255.255",
    "0.0.0.0", "0.1.2.3", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1",
  ]) assert.equal(isPublicIp(ip), false, ip);
});

test("IPv6: only global unicast is public, and an IPv4 address inside one is judged as that address", () => {
  for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "[2606:4700:4700::1111]", "2a00:1450:4001:81b::200e"]) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of [
    "::", "::1", "[::1]", "0:0:0:0:0:0:0:1", "fe80::1", "fe80::1%eth0", "febf::1", "fc00::1", "fd12:3456::1", "ff02::1", "fec0::1", "2001:db8::1", "2001::1", "100::1", "::2",
  ]) assert.equal(isPublicIp(ip), false, ip);
});

test("IPv4 inside IPv6, in every form, is judged as the IPv4 address", () => {
  const cases: [string, boolean][] = [
    ["::ffff:127.0.0.1", false], ["::ffff:7f00:1", false], ["[::ffff:7f00:1]", false], ["0:0:0:0:0:ffff:7f00:1", false], ["::ffff:10.0.0.1", false], ["::ffff:a00:1", false],
    ["::ffff:192.168.0.1", false], ["::ffff:169.254.169.254", false], ["::ffff:a9fe:a9fe", false], ["::ffff:100.64.0.1", false], ["::ffff:0.0.0.0", false],
    ["::ffff:8.8.8.8", true], ["::ffff:808:808", true],
    ["::127.0.0.1", false], ["::7f00:1", false], ["::8.8.8.8", true],
    ["64:ff9b::7f00:1", false], ["64:ff9b::127.0.0.1", false], ["64:ff9b::a00:1", false], ["64:ff9b::808:808", true],
    ["2002:7f00:1::1", false], ["2002:0a00:0001::", false], ["2002:c0a8:101::1", false], ["2002:808:808::1", true],
  ];
  for (const [ip, expected] of cases) {
    assert.equal(isPublicIp(ip), expected, ip);
  }
});

test("what is not an address is not public", () => {
  for (const text of ["", "localhost", "example.com", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.-4", "::g", "1::2::3", ":::", "[8.8.8.8]x", "0x7f.0.0.1"]) assert.equal(isPublicIp(text), false, text);
});

test("the hosts of X are recognised, with subdomains, case and a trailing dot, and no other host", () => {
  for (const host of ["x.com", "X.COM", "twitter.com", "www.x.com", "mobile.twitter.com", "a.b.x.com", "x.com.", "api.twitter.com"]) assert.equal(isXHost(host), true, host);
  for (const host of ["notx.com", "x.com.evil.example", "xx.com", "example.com", "twitter.com.example", "x.co", "t.co", "ax.com"]) assert.equal(isXHost(host), false, host);
});

const none = new Set<string>();
const table = (map: Record<string, string[]>): Resolver => async (host) => {
  const found = map[host];
  if (!found) throw new Error("ENOTFOUND");
  return found;
};

test("a URL's host is classified by number or by name, in every form a browser reads", async () => {
  const rules = { resolve: table({ "pub.example": ["8.8.8.8", "2606:4700::1"], "priv.example": ["10.0.0.5"], "mixed.example": ["8.8.8.8", "127.0.0.1"], "v6local.example": ["::1"] }), testPublic: none };
  const verdict = (url: string) => classify(new URL(url), rules);
  const expected: [string, string][] = [
    ["http://8.8.8.8/", "public"],
    ["http://[2606:4700:4700::1111]/", "public"],
    ["http://127.0.0.1/", "local"],
    ["http://2130706433/", "local"],
    ["http://0x7f.1/", "local"],
    ["http://0177.0.0.1/", "local"],
    ["http://127.1/", "local"],
    ["http://[::1]:8080/", "local"],
    ["http://[::ffff:127.0.0.1]/", "local"],
    ["http://[::ffff:7f00:1]/", "local"],
    ["http://[0:0:0:0:0:ffff:a00:1]/", "local"],
    ["http://[fd00::1]/", "local"],
    ["http://[fe80::1]/", "local"],
    ["http://0.0.0.0/", "local"],
    ["http://169.254.169.254/latest/meta-data", "local"],
    ["http://100.64.1.1/", "local"],
    ["http://localhost/", "local"],
    ["http://LOCALHOST:3000/", "local"],
    ["http://localhost./", "local"],
    ["http://app.localhost/", "local"],
    ["http://a.b.localhost:1/", "local"],
    ["http://pub.example/", "public"],
    ["http://priv.example/", "local"],
    ["http://v6local.example/", "local"],
    ["http://mixed.example/", "mixed"],
    ["http://missing.example/", "unknown"],
  ];
  for (const [url, want] of expected) assert.equal(await verdict(url), want, url);
});

test("a check on loopback can mark one host and port public, and only that one", async () => {
  const rules = { resolve: table({}), testPublic: new Set(["127.0.0.1:5000"]) };
  assert.equal(await classify(new URL("http://127.0.0.1:5000/x"), rules), "public");
  assert.equal(await classify(new URL("http://127.0.0.1:5001/"), rules), "local");
  assert.equal(await classify(new URL("http://127.0.0.1/"), rules), "local");
  assert.equal(connectedPublic("127.0.0.1", 5000, rules), true);
  assert.equal(connectedPublic("127.0.0.1", 5001, rules), false);
  assert.equal(connectedPublic("[::1]", 5000, rules), false);
  assert.equal(connectedPublic("8.8.8.8", 443, rules), true);
});
