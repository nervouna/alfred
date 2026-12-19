import { once } from "node:events";
import { lstatSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { need } from "./host.ts";

export function takeInput(env: NodeJS.ProcessEnv, required: boolean) {
  const key = env.ALFRED_OPENAI_API_KEY;
  delete env.ALFRED_OPENAI_API_KEY;
  if (!required) {
    need(key === undefined);
    return;
  }
  need(key && key.length <= 2048 && !/\s/.test(key));
  return key;
}

export async function serveInput(root: string, session: string, key: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const stat = lstatSync(root);
  need(stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o700);
  let peer: Socket | undefined;
  const server = createServer({ allowHalfOpen: true }, socket => {
    if (peer) return socket.destroy();
    peer = socket;
    server.close();
    socket.on("error", () => socket.destroy());
    let request = "";
    socket.setEncoding("utf8").on("data", chunk => {
      request += chunk;
      if (request.length > session.length) socket.destroy();
    });
    socket.once("end", () => socket.end(request === session && !signal.aborted ? key : ""));
  });
  await once(server.listen(join(root, "live.sock")), "listening");
  const closed = once(server, "close");
  function close() {
    peer?.destroy();
    if (server.listening) server.close();
  }
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  const expiry = setTimeout(close, 5 * 60_000);
  return async () => {
    clearTimeout(expiry);
    signal.removeEventListener("abort", close);
    close();
    await closed;
  };
}

export async function receiveInput(root: string, session: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const socket = createConnection({ path: join(root, "live.sock"), signal: timeout });
  try {
    socket.end(session);
    let key = "";
    for await (const part of socket.setEncoding("utf8")) {
      key += part;
      need(key.length <= 2048);
    }
    timeout.throwIfAborted();
    need(key && !/\s/.test(key));
    return key;
  } finally {
    socket.destroy();
  }
}
