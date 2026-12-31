import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage, RequestListener } from "node:http";
import { createServer, request } from "node:https";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { TLSSocket } from "node:tls";

import { AccessVerifier } from "../../workbench/access.ts";

const address = "127.0.0.1";

export function certificate(directory: string) {
  const cwd = mkdtempSync(join(directory, "tls-"));
  try {
    const config = join(cwd, "req.cnf");
    writeFileSync(config, [
      "[req]", "distinguished_name=dn", "prompt=no", "x509_extensions=extensions",
      "[dn]", "CN=loopback.invalid", "[extensions]", "subjectAltName=IP:" + address,
    ].join("\n") + "\n");
    execFileSync("openssl", [
      "req", "-x509", "-config", config, "-days", "1", "-newkey", "rsa:2048", "-nodes",
      "-keyout", "key.pem", "-out", "cert.pem",
    ], { cwd, env: { OPENSSL_CONF: config }, timeout: 10_000, stdio: "ignore" });
    return { key: readFileSync(join(cwd, "key.pem")), cert: readFileSync(join(cwd, "cert.pem")) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function issuer() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kty: "RSA", kid: "test" };
  const config = { teamDomain: "issuer.invalid", aud: "home", ownerEmail: "owner@example.invalid", serviceClientId: "app" };
  const verifier = new AccessVerifier(config, { fetcher: async () => ({ keys: [jwk] }) });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  function issue(aud: string) {
    const header = encode({ alg: "RS256", kid: jwk.kid });
    const exp = Math.floor(Date.now() / 1000) + 120;
    const claims = encode({ iss: verifier.issuer, aud, exp, common_name: config.serviceClientId });
    const payload = header + "." + claims;
    return payload + "." + sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url");
  }
  return { verifier, assertion: issue(config.aud), other: issue("other") };
}

export async function listen(t: TestContext, directory: string, handler: RequestListener) {
  const { key, cert } = certificate(directory);
  const clients = new Set<ClientRequest>();
  let offline = false;
  const server = createServer({ key, cert }, (req, res) => {
    if (offline) return res.destroy();
    if (req.method === "POST" && req.url === "/api/commands") return handler(req, res);
    if (req.method === "GET" && req.url === "/api/events") return handler(req, res);
    res.writeHead(404).end();
  });
  key.fill(0);
  t.after(async () => {
    const signal = AbortSignal.timeout(5000);
    const closed = [once(server, "close", { signal })];
    server.close();
    for (const client of clients) {
      closed.push(once(client, "close", { signal }));
      client.destroy();
    }
    server.closeAllConnections();
    await Promise.all(closed);
    assert.equal(clients.size, 0);
    assert.equal(server.listening, false);
  });
  server.listen(0, address);
  await once(server, "listening", { signal: AbortSignal.timeout(5000) });
  const bound = server.address();
  assert.ok(bound && typeof bound === "object" && bound.address === address);
  const port = bound.port;
  function client(token: string, assertion?: string) {
    const counts = { commands: 0, streams: 0, reconnects: 0, disconnects: 0 };
    const roundTrips: number[] = [];
    async function send(command?: object, after?: number) {
      const headers: Record<string, string> = { Authorization: "Bearer " + token };
      if (assertion) headers["Cf-Access-Jwt-Assertion"] = assertion;
      if (after !== undefined) headers["Last-Event-ID"] = String(after);
      if (command) headers["Content-Type"] = "application/json";
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request({
          hostname: address, port, ca: cert, agent: false, rejectUnauthorized: true,
          method: command ? "POST" : "GET", path: command ? "/api/commands" : "/api/events",
          signal: AbortSignal.timeout(20_000), headers,
        }, resolve);
        clients.add(req);
        req.once("close", () => clients.delete(req));
        req.on("error", reject);
        req.end(JSON.stringify(command));
      });
      assert.ok(res.socket instanceof TLSSocket && res.socket.authorized);
      return res;
    }
    async function post(command: object, expected: number, receipt?: object) {
      counts.commands++;
      const start = performance.now();
      const res = await send(command);
      let body = "";
      res.setEncoding("utf8");
      for await (const chunk of res) {
        body += chunk;
        assert.ok(body.length <= 4096);
      }
      roundTrips.push(Number((performance.now() - start).toFixed(2)));
      assert.equal(res.statusCode, expected);
      if (receipt) assert.ok(body === JSON.stringify(receipt), "Unexpected command receipt");
    }
    async function refused(command: object, status: number) {
      await post(command, status);
      const res = await send();
      res.destroy();
      assert.equal(res.statusCode, status);
    }
    async function stream(after?: number) {
      const res = await send(undefined, after);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-type"], "text/event-stream");
      const frames = blocks(res);
      async function next() {
        try {
          const frame = await frames.next();
          assert.ok(!frame.done, "Unexpected end of stream");
          return frame.value;
        } catch (error) {
          counts.disconnects++;
          throw error;
        }
      }
      assert.ok(await next() === ": ping");
      counts.streams++;
      if (after !== undefined) counts.reconnects++;
      return { next, close: () => res.destroy() };
    }
    return { post, refused, stream, counts, roundTrips };
  }
  function interrupt() {
    offline = true;
    server.closeAllConnections();
  }
  return { port, client, interrupt, restore: () => { offline = false; } };
}

async function* blocks(res: IncomingMessage) {
  res.setEncoding("utf8");
  let pending = "";
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    assert.ok(size <= 64 * 1024, "Stream limit reached");
    pending += chunk;
    for (let end = pending.indexOf("\n\n"); end >= 0; end = pending.indexOf("\n\n")) {
      yield pending.slice(0, end);
      pending = pending.slice(end + 2);
    }
  }
}
