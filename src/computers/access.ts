// What the owner has let each bot do on each computer (docs/computers.md, "Grants"). The owner's decisions are
// `computer.access` events in the event log; this store folds them, on replay and as they are appended, into the
// current grant per bot and computer. A `none` event withdraws a grant. Nothing here reaches a computer: a grant is
// inert until a tool reads it.

import type { ComputerAccessChange, ComputerExecRecord, Event } from "../api/schema.ts";
import { type EventLog, sharedEventLog } from "../events.ts";
import { describeError, log } from "../log.ts";

/** A bot's current access to one computer, with the computer's name as it was when the owner decided. */
export interface Grant {
  botId: string;
  computerId: string;
  computerName: string;
  profile: "observe" | "operate";
}

/** A grant that changed: what the bot had on the computer before (`from`) and has now (`to`); undefined is none. */
export interface GrantChange {
  botId: string;
  computerId: string;
  from?: Grant;
  to?: Grant;
}

/** Whether the change takes access away: the grant was withdrawn, or lowered from `operate` to `observe`. A raise, a first grant and the same profile again do not. */
export function reducesAccess({ from, to }: GrantChange): boolean {
  if (!from) return false;
  return !to || (from.profile === "operate" && to.profile === "observe");
}

export interface ComputerAccessOptions {
  events?: EventLog;
}

export class ComputerAccess {
  private readonly events: EventLog;
  /** Keyed by bot and computer; the first grant of a pair keeps its place when the pair changes. */
  private readonly grants = new Map<string, Grant>();
  private readonly listeners = new Set<(change: GrantChange) => void>();

  /** Replays the log from event 0. */
  constructor({ events = sharedEventLog() }: ComputerAccessOptions = {}) {
    this.events = events;
    // One read: readSince parses the whole file whatever its limit, so paging would parse it once per page.
    for (const event of events.readSince(0, Number.MAX_SAFE_INTEGER)) this.fold(event);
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

  /**
   * Calls `listener` after each decision folded while the process runs (never for the replay in the constructor), with
   * the grant before and after. The store reaches no computer: whoever listens acts. The returned function stops it.
   */
  onChange(listener: (change: GrantChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Appends the owner's decision to the event log and folds it. Returns the event, or undefined when it could not be written (nothing then changes). */
  record(change: ComputerAccessChange): Event | undefined {
    const event = this.events.append("computer.access", change);
    if (event) this.apply(event);
    return event;
  }

  /** Appends the record of one `computer_exec` call (no output, only its size) to the event log. Returns the event, or undefined when it could not be written. Grants are unaffected. */
  recordExec(record: ComputerExecRecord): Event | undefined {
    return this.events.append("computer.exec", record);
  }

  /** Folds an event appended while running and tells the listeners what it changed. */
  private apply(event: Event): void {
    if (event.type !== "computer.access") return;
    const { botId, computerId } = event.data;
    const from = this.get(botId, computerId);
    this.fold(event);
    const to = this.get(botId, computerId);
    const change: GrantChange = { botId, computerId, ...(from ? { from } : {}), ...(to ? { to } : {}) };
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (err) {
        log.error(`a computer access listener failed: ${describeError(err)}`);
      }
    }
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
