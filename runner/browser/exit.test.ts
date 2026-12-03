import assert from "node:assert/strict";
import net from "node:net";
import { test, type TestContext } from "node:test";

import type { Resolver, Rules } from "./address.ts";
import { Exit } from "./exit.ts";

/** A server that answers what it is sent, and counts its connections. */
async function echo(t: TestContext): Promise<{ port: number; seen: () => number }> {
  let count = 0;
  const server = net.createServer((socket) => {
    count += 1;
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { port: (server.address() as net.AddressInfo).port, seen: () => count };
}

async function start(t: TestContext, rules: Partial<Rules>): Promise<{ exit: Exit; port: number }> {
  const none: Resolver = async () => {
    throw new Error("no such name");
  };
  const exit = new Exit({ resolve: none, testPublic: new Set(), ...rules });
  const port = await exit.listen();
  t.after(() => exit.close());
  return { exit, port };
}

const name = (host: string) => Buffer.concat([Buffer.from([3, host.length]), Buffer.from(host)]);
const v4 = (ip: string) => Buffer.from([1, ...ip.split(".").map(Number)]);
const v6 = (hex: string) => Buffer.concat([Buffer.from([4]), Buffer.from(hex, "hex")]);

interface Dialed {
  socket: net.Socket;
  code: number;
  next: () => Promise<string>;
  closed: Promise<void>;
}

/** Asks the exit for `address:port`; byte by byte when `slow`. `early` is sent with the request, before the answer. */
async function dial(exitPort: number, address: Buffer, port: number, opts: { slow?: boolean; early?: string; command?: number } = {}): Promise<Dialed> {
  const socket = net.connect(exitPort, "127.0.0.1");
  socket.on("error", () => {});
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  let held = Buffer.alloc(0);
  let wake = () => {};
  socket.on("data", (d) => {
    held = Buffer.concat([held, d]);
    wake();
  });
  const take = async (n: number): Promise<Buffer> => {
    while (held.length < n) await new Promise<void>((resolve) => (wake = resolve));
    const piece = held.subarray(0, n);
    held = held.subarray(n);
    return piece;
  };
  const to = Buffer.alloc(2);
  to.writeUInt16BE(port);
  const request = Buffer.concat([Buffer.from([5, opts.command ?? 1, 0]), address, to, Buffer.from(opts.early ?? "")]);
  socket.write(Buffer.from([5, 1, 0]));
  assert.deepEqual([...(await take(2))], [5, 0]);
  if (opts.slow) for (const byte of request) await new Promise((resolve) => socket.write(Buffer.from([byte]), () => setImmediate(resolve)));
  else socket.write(request);
  const code = (await take(10))[1] as number;
  return { socket, code, closed, next: async () => (await take(4)).toString() };
}

test("a public page's connection to a local address is refused, by number and by name, and nothing arrives", async (t) => {
  const server = await echo(t);
  const { port } = await start(t, { resolve: async () => ["127.0.0.1", "::1", "192.168.1.1"] });
  const local = [v4("127.0.0.1"), v4("10.0.0.1"), v4("0.0.0.0"), v6("00000000000000000000000000000001"), v6("00000000000000000000ffff7f000001"), v6("fe800000000000000000000000000001"), name("localhost"), name("app.localhost"), name("LOCALHOST."), name("127.0.0.1"), name("looks-public.example")];
  for (const address of local) assert.equal((await dial(port, address, server.port)).code, 2, address.toString("latin1"));
  assert.equal(server.seen(), 0);
});

test("the address that was judged is the address that is connected to, whatever the name says next", async (t) => {
  const good = await echo(t);
  const bad = await echo(t);
  // The name has a public address (the marked port) at first and a local one afterwards.
  let asked = 0;
  const { port } = await start(t, { testPublic: new Set([`127.0.0.1:${good.port}`]), resolve: async () => [asked++ === 0 ? "127.0.0.1" : "127.0.0.2"] });
  assert.equal((await dial(port, name("turns.example"), good.port)).code, 0);
  assert.equal(asked, 1, "one connection asks once");
  assert.equal((await dial(port, name("turns.example"), bad.port)).code, 2);
  assert.equal(bad.seen(), 0);
});

test("a local page's connections go through, also with a slow handshake and bytes sent early", async (t) => {
  const server = await echo(t);
  const { exit, port } = await start(t, {});
  exit.setMode("local");
  const one = await dial(port, v4("127.0.0.1"), server.port, { slow: true });
  assert.equal(one.code, 0);
  one.socket.write("ping");
  assert.equal(await one.next(), "ping");
  const early = await dial(port, name("localhost"), server.port, { early: "soon" });
  assert.equal(early.code, 0);
  assert.equal(await early.next(), "soon");
});

test("when the page becomes public, its connections to local addresses end and new ones are refused", async (t) => {
  const server = await echo(t);
  const marked = await echo(t);
  const { exit, port } = await start(t, { testPublic: new Set([`127.0.0.1:${marked.port}`]) });
  exit.setMode("local");
  const local = await dial(port, v4("127.0.0.1"), server.port);
  const open = await dial(port, v4("127.0.0.1"), marked.port);
  exit.setMode("public");
  await local.closed;
  assert.equal((await dial(port, v4("127.0.0.1"), server.port)).code, 2);
  open.socket.write("stay");
  assert.equal(await open.next(), "stay", "a connection to a public address goes on");
});

test("a name that does not resolve, a closed port and any command but connect are answered, not left hanging", async (t) => {
  const { exit, port } = await start(t, {});
  assert.equal((await dial(port, name("missing.example"), 80)).code, 2);
  exit.setMode("local");
  assert.equal((await dial(port, v4("127.0.0.1"), 1)).code, 4);
  assert.equal((await dial(port, v4("127.0.0.1"), 80, { command: 2 })).code, 7);
});

test("the exit says why a connection was not made: a name, a refused port, an address the rules refuse", async (t) => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = (probe.address() as net.AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
  const { exit, port } = await start(t, { resolve: async (host) => (host === "private.test" ? ["10.0.0.1"] : host === "nowhere.test" ? [] : ["127.0.0.1"]) });
  exit.setMode("local");
  for (const [address, to] of [[v4("127.0.0.1"), closedPort], [name("nowhere.test"), 80]] as const) {
    const answer = await dial(port, address, to);
    assert.notEqual(answer.code, 0);
    answer.socket.destroy();
  }
  assert.equal(exit.failureOf("127.0.0.1", closedPort), "net::ERR_CONNECTION_REFUSED");
  assert.equal(exit.failureOf("nowhere.test", 80), "net::ERR_NAME_NOT_RESOLVED");
  exit.setMode("public");
  const refused = await dial(port, name("private.test"), 80);
  assert.notEqual(refused.code, 0);
  refused.socket.destroy();
  assert.equal(exit.failureOf("private.test", 80), "denied");
});
