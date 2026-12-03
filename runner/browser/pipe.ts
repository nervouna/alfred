// The DevTools protocol over `--remote-debugging-pipe`: the browser reads
// messages from our descriptor 3 and writes them to descriptor 4, each JSON
// message ended by a NUL byte. No port is opened, so no other process can
// drive the browser.

import type { Readable, Writable } from "node:stream";

/** A message longer than this ends the connection: the browser is not trusted to be small. */
export const MAX_MESSAGE_BYTES = 128 * 1024 * 1024;

/** Cuts a byte stream into the NUL-ended messages it carries. */
export class NulSplitter {
  #pending: Buffer[] = [];
  #size = 0;

  /** The complete messages in `chunk` (and what came before it); throws when one passes the limit. */
  push(chunk: Buffer): string[] {
    const out: string[] = [];
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end < 0) break;
      this.#pending.push(chunk.subarray(start, end));
      out.push(Buffer.concat(this.#pending).toString("utf8"));
      this.#pending = [];
      this.#size = 0;
      start = end + 1;
    }
    const rest = chunk.subarray(start);
    this.#size += rest.length;
    if (this.#size > MAX_MESSAGE_BYTES) throw new Error("a DevTools message is too long");
    if (rest.length > 0) this.#pending.push(rest);
    return out;
  }
}

export class DevToolsError extends Error {
  code: number;
  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message}`);
    this.code = code;
  }
}

type Params = Record<string, unknown>;
type Handler = (params: any, sessionId: string | undefined) => void;

interface Pending {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class DevTools {
  #output: Writable;
  #next = 1;
  #pending = new Map<number, Pending>();
  #handlers = new Map<string, Handler[]>();
  #closed = false;
  #onClose: Array<(error?: Error) => void> = [];

  constructor(fromBrowser: Readable, toBrowser: Writable) {
    this.#output = toBrowser;
    const splitter = new NulSplitter();
    fromBrowser.on("data", (chunk: Buffer) => {
      try {
        for (const text of splitter.push(chunk)) this.#dispatch(text);
      } catch (err) {
        this.#end(err as Error);
      }
    });
    fromBrowser.on("end", () => this.#end(new Error("the browser closed the DevTools pipe")));
    fromBrowser.on("error", (err) => this.#end(err));
    toBrowser.on("error", (err) => this.#end(err));
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Called once, when the pipe ends or breaks. */
  onClose(fn: (error?: Error) => void): void {
    if (this.#closed) fn();
    else this.#onClose.push(fn);
  }

  on(event: string, handler: Handler): void {
    this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), handler]);
  }

  send<T = any>(method: string, params: Params = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(`${method}: the DevTools pipe is closed`));
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method}: no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      const message = JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) });
      this.#output.write(`${message}\0`);
    });
  }

  #dispatch(text: string): void {
    let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string }; sessionId?: string };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new DevToolsError(pending.method, message.error.code, message.error.message));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (typeof message.method === "string") {
      for (const handler of this.#handlers.get(message.method) ?? []) {
        try {
          handler(message.params ?? {}, message.sessionId);
        } catch {
          // A handler's own failure does not end the connection.
        }
      }
    }
  }

  #end(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const fn of this.#onClose) fn(error);
  }
}
