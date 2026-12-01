// What the owner has let each bot do on each computer (docs/computers.md, "Grants"). The owner's decisions are
// `computer.access` events in the event log; this store folds them, on replay and as they are appended, into the
// current grant per bot and computer. A `none` event withdraws a grant. Nothing here reaches a computer: a grant is
// inert until a tool reads it.

import type { ComputerAccessChange, Event } from "../api/schema.ts";
import { type EventLog, sharedEventLog } from "../events.ts";

/** A bot's current access to one computer, with the computer's name as it was when the owner decided. */
export interface Grant {
  botId: string;
  computerId: string;
  computerName: string;
  profile: "observe" | "operate";
}

export interface ComputerAccessOptions {
  events?: EventLog;
}

const PAGE = 1000;

export class ComputerAccess {
  private readonly events: EventLog;
  /** Keyed by bot and computer; the first grant of a pair keeps its place when the pair changes. */
  private readonly grants = new Map<string, Grant>();

  /** Replays the log from event 0. */
  constructor({ events = sharedEventLog() }: ComputerAccessOptions = {}) {
    this.events = events;
    let after = 0;
    for (;;) {
      const page = events.readSince(after, PAGE);
      for (const event of page) this.fold(event);
      const last = page.at(-1);
      if (!last || page.length < PAGE) break;
      after = last.id;
    }
  }

  /** The current grants, oldest first. */
  list(): Grant[] {
    return [...this.grants.values()].map((grant) => ({ ...grant }));
  }

  /** The bot's current grant on the computer; none when it has none or the owner withdrew it. */
  get(botId: string, computerId: string): Grant | undefined {
    const grant = this.grants.get(key(botId, computerId));
    return grant && { ...grant };
  }

  /** Appends the owner's decision to the event log and folds it. Returns the event, or undefined when it could not be written (nothing then changes). */
  record(change: ComputerAccessChange): Event | undefined {
    const event = this.events.append("computer.access", change);
    if (event) this.fold(event);
    return event;
  }

  private fold(event: Event): void {
    if (event.type !== "computer.access") return;
    const { botId, computerId, computerName, profile } = event.data;
    if (profile === "none") this.grants.delete(key(botId, computerId));
    else this.grants.set(key(botId, computerId), { botId, computerId, computerName, profile });
  }
}

function key(botId: string, computerId: string): string {
  return JSON.stringify([botId, computerId]);
}
