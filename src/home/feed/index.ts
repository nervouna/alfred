import { LiveEventSchema, type Event, type LiveEvent } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import { EventLog, type EventListener } from "../../events.ts";
import { Deliveries } from "../gateway/events.ts";
import { FeedIndex, type Binding, type Source } from "./storage.ts";

export interface FeedOptions {
  database: string;
  mode: "create" | "resume";
  binding: Binding;
  home: Deliveries;
  store: EventLog;
  onError(error: Error): void;
}

export class AppFeed implements ApiEvents {
  readonly #index: FeedIndex;
  readonly #report: FeedOptions["onError"];
  readonly #listeners = new Set<EventListener>();
  readonly #detach: (() => void)[] = [];
  readonly #pending: (number | LiveEvent)[] = [];
  #sent: number;
  #queued: number;
  #publishing = false;
  #closed = false;

  constructor({ database, mode, binding, home, store, onError }: FeedOptions) {
    if (!(home instanceof Deliveries) || !(store instanceof EventLog) || typeof onError !== "function") {
      throw new Error("An app feed requires home deliveries, a dedicated store log and an error handler");
    }
    this.#report = onError;
    this.#index = new FeedIndex(database, mode, binding, { home, store });
    this.#sent = this.#index.length;
    this.#queued = this.#sent;
    try {
      this.#detach.push(home.subscribe(event => this.#receive("home", event)));
      this.#detach.push(store.subscribe(event => this.#receive("store", event)));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #checkOpen() {
    if (this.#closed) throw new Error("App feed closed");
  }

  #capture() {
    this.#index.capture();
    if (this.#queued < this.#index.length) {
      this.#queued = this.#index.length;
      this.#pending.push(this.#queued);
    }
  }

  #receive(source: Source, event: Event | LiveEvent) {
    if (this.#closed) return;
    try {
      this.#capture();
      if ("id" in event) {
        this.#index.verifyNotice(source, event);
      } else {
        const parsed = LiveEventSchema.safeParse(event);
        if (source !== "home" || !parsed.success || parsed.data.type !== "message.delta") {
          throw new Error("Invalid live event");
        }
        const { botId, runId, streamId } = parsed.data.data;
        if (botId || runId !== this.#index.run || streamId !== "reply-" + runId) {
          throw new Error("Unbound provisional text");
        }
        this.#pending.push(parsed.data);
      }
      this.#publish();
    } catch (error) {
      this.close();
      this.#report(new Error("App feed stopped", { cause: error }));
    }
  }

  #notify(event: Event | LiveEvent) {
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue;
      try {
        listener(structuredClone(event));
      } catch (error) {
        this.#listeners.delete(listener);
        this.#report(new Error("App feed listener detached", { cause: error }));
      }
    }
  }

  #publish() {
    if (this.#publishing) return;
    this.#publishing = true;
    try {
      while (this.#pending.length) {
        const item = this.#pending.shift()!;
        if (typeof item !== "number") {
          this.#notify(item);
          continue;
        }
        while (!this.#closed && this.#sent < item) {
          const page = this.#index.readSince(this.#sent, Math.min(64, item - this.#sent));
          for (const event of page) {
            if (this.#closed) return;
            this.#sent = event.id;
            this.#notify(event);
          }
        }
      }
    } finally {
      this.#publishing = false;
    }
  }

  #read<T>(read: () => T) {
    this.#checkOpen();
    try {
      this.#capture();
      this.#publish();
      this.#checkOpen();
      return read();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  lastId() {
    return this.#read(() => this.#index.length);
  }

  readSince(after: number, limit = 1000) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError("Invalid app feed page");
    }
    return this.#read(() => this.#index.readSince(after, limit));
  }

  subscribe(listener: EventListener) {
    this.#checkOpen();
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    this.#pending.length = 0;
    try {
      for (const detach of this.#detach) detach();
    } finally {
      this.#index.close();
    }
  }
}
