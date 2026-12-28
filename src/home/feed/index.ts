import { LiveEventSchema, type Event, type LiveEvent } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import { EventLog, type EventListener } from "../../events.ts";
import { Deliveries } from "../gateway/events.ts";
import { Initiative } from "../initiative/index.ts";
import { FeedIndex, type Binding } from "./storage.ts";

export interface FeedOptions {
  database: string;
  mode: "create" | "resume";
  binding: Binding;
  home: Deliveries;
  store: EventLog;
  initiative?: Initiative;
  onError(error: Error): void;
}

export class AppFeed implements ApiEvents {
  readonly #index: FeedIndex;
  readonly #askedBotId?: string;
  readonly #report: FeedOptions["onError"];
  readonly #listeners = new Set<EventListener>();
  readonly #detach: (() => void)[] = [];
  readonly #pending: (number | LiveEvent)[] = [];
  #sent: number;
  #queued: number;
  #publishing = false;
  #closed = false;

  constructor({ database, mode, binding, home, store, initiative, onError }: FeedOptions) {
    if (!(home instanceof Deliveries) || !(store instanceof EventLog) || typeof onError !== "function") {
      throw new Error("An app feed requires home deliveries, a dedicated store log and an error handler");
    }
    this.#report = onError;
    const profile = Deliveries.askProfile(home);
    if (profile && profile.owner !== binding.owner) throw new Error("Mismatched ask owner");
    this.#askedBotId = profile?.botId;
    const results = initiative === undefined ? undefined : Initiative.deliveries(initiative, binding.owner, binding.bot, store);
    this.#index = new FeedIndex(database, mode, binding, { home, store, initiative: results }, profile?.generation);
    this.#sent = this.#index.length;
    this.#queued = this.#sent;
    try {
      if (results) this.#detach.push(results.subscribe(() => this.#receive()));
      this.#detach.push(home.subscribe(event => this.#receive("home", event)));
      this.#detach.push(store.subscribe(event => this.#receive("store", event)));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  static askedBotId(feed: AppFeed) {
    return feed.#askedBotId;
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

  #receive(...notice: [] | ["home" | "store", Event | LiveEvent]) {
    if (this.#closed) return;
    try {
      this.#capture();
      if (notice.length) this.#verify(...notice);
      this.#publish();
    } catch (error) {
      this.close();
      this.#report(new Error("App feed stopped", { cause: error }));
    }
  }

  #verify(source: "home" | "store", event: Event | LiveEvent) {
    if ("id" in event) {
      this.#index.verifyNotice(source, event);
      return;
    }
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
        for (const page of this.#index.pages(this.#sent, item - this.#sent)) {
          for (const event of page) {
            this.#sent = event.id;
            this.#notify(event);
            if (this.#closed) return;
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
    return this.#read(() => Array.from(this.#index.pages(after, limit)).flat());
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
