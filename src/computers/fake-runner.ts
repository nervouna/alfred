// A runner for tests: it speaks the computer channel's protocol (docs/computers.md)
// over a real HTTP connection, either straight to Alfred's socket (setting the
// role and device headers the workbench would set) or through the workbench's
// /api/runner routes with a device token. It runs no process: a test makes it
// say what a runner would say.

import crypto from "node:crypto";
import http from "node:http";

import { DownMessageSchema } from "./protocol.ts";
import type { DownMessage, UpEvent } from "./protocol.ts";

export type RunnerTarget =
  /** Alfred's socket, with the headers the workbench adds for a computer. */
  | { socket: string; deviceId: string; role?: string }
  /** The workbench at `url`, authenticated with a device token. */
  | { url: string; token: string };

export interface PostReply {
  status: number;
  json: unknown;
}

export class FakeRunner {
  readonly bootId: string;
  /** Every down message received, across streams, in order. */
  readonly messages: DownMessage[] = [];
  /** The sequence number of the last batch posted. */
  seq = 0;
  /** The HTTP status of the last stream request, and its body when it was not 200. */
  streamStatus = 0;
  streamBody = "";
  /** Called with each down message as it arrives, after it is kept in `messages`: for a test that wires the runner to something that acts on it. */
  onMessage?: (message: DownMessage) => void;
  private response?: http.IncomingMessage;
  private request?: http.ClientRequest;
  private ended = false;

  private readonly target: RunnerTarget;

  constructor(target: RunnerTarget, bootId: string = `boot-${crypto.randomBytes(4).toString("hex")}`) {
    this.target = target;
    this.bootId = bootId;
  }

  private options(method: string, route: "stream" | "results", extra: http.OutgoingHttpHeaders = {}, agent: http.Agent | false = false): http.RequestOptions {
    if ("socket" in this.target) {
      const headers: http.OutgoingHttpHeaders = { "Alfred-Device-Id": this.target.deviceId, ...extra };
      if (this.target.role !== "") headers["Alfred-Device-Role"] = this.target.role ?? "computer";
      return { socketPath: this.target.socket, method, path: `/runner/${route}`, headers, agent };
    }
    const url = new URL(this.target.url);
    return { host: url.hostname, port: url.port, method, path: `/api/runner/${route}`, headers: { Authorization: `Bearer ${this.target.token}`, ...extra }, agent };
  }

  /** Opens the request stream; resolves with its HTTP status once the headers are in. A 200 goes on to deliver messages. */
  connect(): Promise<number> {
    this.ended = false;
    return new Promise((resolve, reject) => {
      const req = http.request(this.options("GET", "stream"), (res) => {
        this.response = res;
        this.streamStatus = res.statusCode ?? 0;
        this.streamBody = "";
        let pending = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (res.statusCode !== 200) {
            this.streamBody += chunk;
            return;
          }
          pending += chunk;
          for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
            const line = pending.slice(0, nl);
            pending = pending.slice(nl + 1);
            const message = DownMessageSchema.parse(JSON.parse(line));
            this.messages.push(message);
            this.onMessage?.(message);
          }
        });
        res.on("close", () => (this.ended = true));
        resolve(this.streamStatus);
      });
      this.request = req;
      req.on("error", (err) => (this.ended ? undefined : reject(err)));
      req.end();
    });
  }

  /** Whether the stream has ended, from either side. */
  get streamClosed(): boolean {
    return this.ended;
  }

  /** Cuts the stream as a dropped connection would. */
  drop(): void {
    this.ended = true;
    this.response?.destroy();
    this.request?.destroy();
  }

  /** The messages of one type, in order. */
  of<T extends DownMessage["type"]>(type: T): Extract<DownMessage, { type: T }>[] {
    return this.messages.filter((m): m is Extract<DownMessage, { type: T }> => m.type === type);
  }

  /** Waits until a message matches, then returns the first that does. */
  async waitFor(check: (m: DownMessage) => boolean, label: string, ms = 5000): Promise<DownMessage> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.messages.find(check);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Waits for the nth `exec` (1 for the first) and returns its job id. */
  async nextJob(n = 1): Promise<string> {
    const label = `exec ${n}`;
    for (let i = 0; i < 1000; i++) {
      const execs = this.of("exec");
      if (execs.length >= n) return execs[n - 1]?.jobId ?? "";
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  /** Posts the next batch of the boot: the sequence number grows by one. */
  post(events: unknown[]): Promise<PostReply> {
    this.seq += 1;
    return this.postBody({ bootId: this.bootId, seq: this.seq, events });
  }

  /** Posts a body as it is: a replayed batch, a forged one, a broken one. */
  postBody(body: unknown, headers: http.OutgoingHttpHeaders = {}, agent: http.Agent | false = false): Promise<PostReply> {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(this.options("POST", "results", { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers }, agent), (res) => {
        res.setEncoding("utf8");
        let out = "";
        res.on("data", (chunk: string) => (out += chunk));
        res.on("end", () => {
          let json: unknown = out;
          try {
            json = JSON.parse(out);
          } catch {
            // Not JSON: the text stays.
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on("error", reject);
      req.end(text);
    });
  }

  /** The `report` a runner sends first after a connect. */
  report(jobIds: string[]): Promise<PostReply> {
    return this.post([{ type: "report", jobIds }]);
  }

  /** An `output` event with the text as bytes. */
  static output(jobId: string, text: string | Buffer, stream: "stdout" | "stderr" = "stdout"): UpEvent {
    return { type: "output", jobId, stream, data: Buffer.from(text).toString("base64") };
  }

  /** An `exit` event; the fields not given are a clean exit with code 0. */
  static exit(jobId: string, over: Partial<Extract<UpEvent, { type: "exit" }>> = {}): UpEvent {
    return { type: "exit", jobId, code: 0, signal: null, durationMs: 5, truncated: false, stoppedBy: null, ...over };
  }
}
