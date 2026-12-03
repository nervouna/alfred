// The browser's only way out: a SOCKS5 server on loopback, inside the program.
// The browser hands it names and never resolves one itself, so the address that
// was judged is the address that is connected to. While the page is public, it
// connects to public addresses only, whatever asked: a document, an image, a
// script or a socket.

import net from "node:net";

import { isPublicIp, type Rules } from "./address.ts";

const CONNECT_MS = 15_000;
const HANDSHAKE_LIMIT = 1024;

const MAX_FAILURES = 200;

/** The browser's own name for what a failed connection was, which it cannot tell from a SOCKS reply: all of them are one error to it. */
const DIAL_FAILURES: Record<string, string> = {
  ECONNREFUSED: "net::ERR_CONNECTION_REFUSED",
  ETIMEDOUT: "net::ERR_CONNECTION_TIMED_OUT",
  ECONNRESET: "net::ERR_CONNECTION_RESET",
};

const REPLY = { ok: 0, refused: 2, unreachable: 4, command: 7 } as const;

export class Exit {
  #rules: Rules;
  #mode: "public" | "local" = "public";
  #server: net.Server;
  #sockets = new Set<net.Socket>();
  /** Connections that are up and go to an address that is not public. */
  #local = new Set<net.Socket>();
  /** Why the last connection to `host:port` was not made, as a `net::ERR_…` name, or "denied" when the rules did not allow it. */
  #failures = new Map<string, string>();

  constructor(rules: Rules) {
    this.#rules = rules;
    this.#server = net.createServer((client) => {
      this.#track(client);
      void this.#serve(client).catch(() => client.destroy());
    });
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => resolve((this.#server.address() as net.AddressInfo).port));
    });
  }

  close(): void {
    this.#server.close();
    for (const socket of this.#sockets) socket.destroy();
  }

  /** Public pages: connections to local addresses that are already up are ended, so that no page after this one is given them. */
  setMode(mode: "public" | "local"): void {
    this.#mode = mode;
    if (mode === "public") for (const socket of this.#local) socket.destroy();
  }

  /** Why the last connection to `host` and `port` (a name or an IPv4 address, lower case) was not made, if it was not. */
  failureOf(host: string, port: number): string | undefined {
    return this.#failures.get(`${host}:${port}`);
  }

  #fail(host: string, port: number, reason: string): void {
    const key = `${host}:${port}`;
    this.#failures.delete(key);
    this.#failures.set(key, reason);
    if (this.#failures.size > MAX_FAILURES) this.#failures.delete(this.#failures.keys().next().value as string);
  }

  #track(socket: net.Socket): void {
    this.#sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.#sockets.delete(socket));
  }

  /** Where a connection to `host` may go now, in the order to try. */
  async #addresses(host: string, port: number): Promise<{ address: string; port: number; local: boolean }[]> {
    const mapped = this.#rules.testNames?.get(host);
    if (mapped) return [{ ...mapped, local: false }];
    const all = net.isIP(host) !== 0 ? [host] : host === "localhost" || host.endsWith(".localhost") ? ["127.0.0.1", "::1"] : await this.#rules.resolve(host);
    if (all.length === 0) throw new Error("the name has no address");
    const known = all.map((address) => ({ address, port, local: !(isPublicIp(address) || this.#rules.testPublic.has(`${address}:${port}`)) }));
    return this.#mode === "local" ? known : known.filter((a) => !a.local);
  }

  async #serve(client: net.Socket): Promise<void> {
    const read = reader(client);
    const [version, methods] = await read(2);
    if (version !== 5) return void client.destroy();
    await read(methods as number);
    client.write(Buffer.from([5, 0]));
    const [, command, , kind] = await read(4);
    let host: string;
    if (kind === 1) host = [...(await read(4))].join(".");
    else if (kind === 3) host = (await read((await read(1))[0] as number)).toString("latin1").toLowerCase().replace(/\.+$/, "");
    else if (kind === 4) host = (await read(16)).toString("hex").replace(/(.{4})(?=.)/g, "$1:");
    else return void client.destroy();
    const port = (await read(2)).readUInt16BE();
    const answer = (code: number): void => void client.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
    if (command !== 1) {
      answer(REPLY.command);
      return void client.end();
    }

    let unresolved = false;
    const candidates = await this.#addresses(host, port).catch(() => {
      unresolved = true;
      return [];
    });
    let why = unresolved ? "net::ERR_NAME_NOT_RESOLVED" : "denied";
    for (const { address, port: to, local } of candidates) {
      const upstream = await this.#dial(address, to);
      if (typeof upstream === "string") {
        why = DIAL_FAILURES[upstream] ?? "net::ERR_ADDRESS_UNREACHABLE";
        continue;
      }
      // The page may have become public while this was connecting.
      if (client.destroyed || (local && this.#mode === "public")) {
        upstream.destroy();
        break;
      }
      if (local) {
        this.#local.add(upstream);
        upstream.once("close", () => this.#local.delete(upstream));
      }
      client.once("close", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      this.#failures.delete(`${host}:${port}`);
      answer(REPLY.ok);
      read.rest(upstream);
      upstream.pipe(client);
      return;
    }
    this.#fail(host, port, why);
    answer(candidates.length === 0 ? REPLY.refused : REPLY.unreachable);
    client.end();
  }

  /** The connection, or the error code (or "ETIMEDOUT") that it was not made with. */
  #dial(host: string, port: number): Promise<net.Socket | string> {
    return new Promise((resolve) => {
      const socket = net.connect({ host, port });
      this.#track(socket);
      let code = "";
      socket.on("error", (err: NodeJS.ErrnoException) => (code ||= err.code ?? "EUNKNOWN"));
      const timer = setTimeout(() => {
        code ||= "ETIMEDOUT";
        socket.destroy();
      }, CONNECT_MS);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("close", () => {
        clearTimeout(timer);
        resolve(code || "EUNKNOWN");
      });
    });
  }
}

/** Reads a handshake in exact pieces; `rest` then hands what follows to another socket. */
function reader(socket: net.Socket) {
  let held = Buffer.alloc(0);
  let wake: (() => void) | undefined;
  const onData = (data: Buffer) => {
    held = Buffer.concat([held, data]);
    if (held.length > HANDSHAKE_LIMIT) socket.pause();
    wake?.();
  };
  socket.on("data", onData);
  socket.once("close", () => wake?.());
  const read = async (n: number): Promise<Buffer> => {
    while (held.length < n) {
      if (socket.destroyed) throw new Error("the connection closed in the handshake");
      await new Promise<void>((resolve) => (wake = resolve));
    }
    const piece = held.subarray(0, n);
    held = held.subarray(n);
    return piece;
  };
  read.rest = (to: net.Socket): void => {
    socket.off("data", onData);
    if (held.length > 0) to.write(held);
    socket.pipe(to);
  };
  return read;
}
