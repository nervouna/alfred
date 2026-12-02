// A stand-in for Alfred's side of the channel, for the runner's tests: the two
// routes over a loopback HTTP server, with the sequence rules of docs/computers.md
// and hooks to break them on purpose. It lives beside the runner and imports
// nothing but `node:` and the runner itself.

import http from "node:http";
import type { AddressInfo } from "node:net";

import type { RunnerConfig } from "./config.ts";
import { parseBatch } from "./protocol.ts";
import type { Batch, UpEvent } from "./protocol.ts";

export const DEVICE_TOKEN = "t".repeat(43);
export const ACCESS_ID = "stand-in.access";
export const ACCESS_SECRET = "stand-in-secret";

export interface StandInOptions {
  keepAliveMs?: number;
  /** Send the greeting when a stream opens; true when omitted. */
  greet?: boolean;
}

export interface Answer {
  status: number;
  json: unknown;
}

export class StandIn {
  url = "";
  /** Every batch that was applied, in order. */
  readonly applied: Batch[] = [];
  /** Every event applied, in order. */
  readonly events: UpEvent[] = [];
  /** Every POST that arrived, applied or not. */
  readonly posts: { body: unknown; status: number; json?: unknown }[] = [];
  /** Header sets of the requests that arrived. */
  readonly headers: http.IncomingHttpHeaders[] = [];
  streamsOpened = 0;
  /** Answers the next POSTs with this instead of applying them (one entry per POST). */
  answers: Answer[] = [];
  /** While set, every POST is answered 503. */
  failPosts = false;
  /** For this many POSTs, the batch is applied and the answer is 503, as when an answer is lost on the way. */
  loseAcks = 0;
  /** The greeting's keep-alive interval. */
  keepAliveMs: number;
  greet: boolean;
  private bootId?: string;
  private seq = 0;
  private readonly streams = new Set<http.ServerResponse>();
  private readonly sockets = new Set<import("node:net").Socket>();
  private server?: http.Server;

  constructor(opts: StandInOptions = {}) {
    this.keepAliveMs = opts.keepAliveMs ?? 15_000;
    this.greet = opts.greet ?? true;
  }

  async start(port = 0): Promise<this> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => this.server?.listen(port, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    this.dropStream();
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  /** Writes one message to the open stream. */
  send(message: unknown): void {
    const line = typeof message === "string" ? message : JSON.stringify(message);
    for (const res of this.streams) res.write(`${line}\n`);
  }

  /** Cuts the stream as a dropped connection does. */
  dropStream(): void {
    for (const res of this.streams) res.destroy();
    this.streams.clear();
  }

  exec(jobId: string, argv: string[], over: Record<string, unknown> = {}): void {
    this.send({ type: "exec", jobId, profile: "observe", argv, timeoutMs: 30_000, outputCapBytes: 1_048_576, ...over });
  }

  /** The output of a job, joined, per stream. */
  output(jobId: string, stream: "stdout" | "stderr" = "stdout"): string {
    return Buffer.concat(this.events.filter((e) => e.type === "output" && e.jobId === jobId && e.stream === stream).map((e) => Buffer.from((e as { data: string }).data, "base64"))).toString();
  }

  exitOf(jobId: string): Extract<UpEvent, { type: "exit" }> | undefined {
    return this.events.find((e): e is Extract<UpEvent, { type: "exit" }> => e.type === "exit" && e.jobId === jobId);
  }

  async waitFor(check: () => boolean, label: string, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    this.headers.push(req.headers);
    const ok =
      req.headers.authorization === `Bearer ${DEVICE_TOKEN}` &&
      req.headers["cf-access-client-id"] === ACCESS_ID &&
      req.headers["cf-access-client-secret"] === ACCESS_SECRET;
    if (!ok) {
      res.writeHead(401).end("{}");
      req.resume();
      return;
    }
    if (req.method === "GET" && req.url === "/api/runner/stream") {
      this.streamsOpened += 1;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.flushHeaders();
      this.streams.add(res);
      res.once("close", () => this.streams.delete(res));
      if (this.greet) this.send({ type: "hello", streamId: `s-${this.streamsOpened}`, keepAliveMs: this.keepAliveMs });
      return;
    }
    if (req.method === "POST" && req.url === "/api/runner/results") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const answer = this.answer(Buffer.concat(chunks).toString());
        const post = this.posts[this.posts.length - 1]!;
        post.status = answer.status;
        post.json = answer.json;
        res.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.json));
      });
      return;
    }
    res.writeHead(404).end("{}");
    req.resume();
  }

  private answer(text: string): Answer {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    this.posts.push({ body, status: 0 });
    const forced = this.answers.shift();
    if (forced) return forced;
    if (this.failPosts) return { status: 503, json: { error: "down" } };
    const parsed = parseBatch(body);
    if (!parsed.ok) return { status: 400, json: { error: parsed.error } };
    const batch = parsed.value;
    if (this.bootId === batch.bootId) {
      if (batch.seq <= this.seq) return { status: 200, json: { ack: batch.seq, duplicate: true } };
      if (batch.seq !== this.seq + 1) return { status: 409, json: { error: "gap", expectedSeq: this.seq + 1 } };
    } else if (this.bootId !== undefined && batch.seq !== 1) {
      return { status: 409, json: { error: "new boot id starts at 1", expectedSeq: 1 } };
    }
    this.bootId = batch.bootId;
    this.seq = batch.seq;
    this.applied.push(batch);
    this.events.push(...batch.events);
    if (this.loseAcks > 0) {
      this.loseAcks -= 1;
      return { status: 503, json: { error: "answer lost" } };
    }
    return { status: 200, json: { ack: batch.seq } };
  }
}

/** A runner configuration that points at a stand-in, with quick backoff. */
export function makeConfig(url: string, workRoot: string, over: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    server: url,
    accessClientId: ACCESS_ID,
    accessClientSecret: ACCESS_SECRET,
    deviceId: "dev-1",
    deviceToken: DEVICE_TOKEN,
    workRoot,
    outageQueueBytes: 8 * 1024 * 1024,
    backoffCeilingMs: 100,
    unenforcedProfiles: false,
    executor: "process-group",
    folders: [],
    ...over,
  };
}
