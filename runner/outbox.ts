// What the runner has to say and Alfred has not acknowledged: output, exits and
// the report that opens each connection. Events wait here, in the order they
// happened, until a batch carries them; a batch that was built is kept as it is
// until Alfred acknowledges it, so repeating it is always safe.

import crypto from "node:crypto";

import { MAX_EVENTS_PER_BATCH, MAX_REPORTED_JOBS, MAX_RESULTS_BYTES } from "./protocol.ts";
import type { Exit, UpEvent } from "./protocol.ts";

/** Raw output bytes in one event: base64 grows them by a third, and a batch stays far below the body limit. */
const MAX_CHUNK_BYTES = 48 * 1024;
/** A batch is closed once its events are about this many bytes of JSON: about half the body limit. */
const BATCH_TARGET_BYTES = MAX_RESULTS_BYTES / 2;
const EVENT_OVERHEAD_BYTES = 160;

export interface FrozenBatch {
  seq: number;
  body: string;
  events: UpEvent[];
  /** Output bytes the batch carries, given back to the bound once it is acknowledged. */
  outputBytes: number;
}

function newBootId(): string {
  return `b-${crypto.randomBytes(6).toString("hex")}`;
}

export class Outbox {
  private readonly boundBytes: number;
  private events: UpEvent[] = [];
  /** Output bytes held, in `events` and in the batch in flight. */
  private held = 0;
  private inflight?: FrozenBatch;
  private nextSeq = 1;
  bootId = newBootId();

  constructor(boundBytes: number) {
    this.boundBytes = boundBytes;
  }

  /** Output bytes waiting or in flight. */
  get heldBytes(): number {
    return this.held;
  }

  /** Queues output; false when the bound across all jobs left no room for all of it (what fits is kept). */
  output(jobId: string, stream: "stdout" | "stderr", data: Buffer): boolean {
    const room = Math.max(0, this.boundBytes - this.held);
    const kept = data.subarray(0, room);
    for (let at = 0; at < kept.length; at += MAX_CHUNK_BYTES) {
      const chunk = kept.subarray(at, at + MAX_CHUNK_BYTES);
      this.events.push({ type: "output", jobId, stream, data: chunk.toString("base64") });
    }
    this.held += kept.length;
    return kept.length === data.length;
  }

  /** Queues an exit. Exits are always kept. */
  exit(event: Exit): void {
    this.events.push(event);
  }

  /**
   * Puts a report first among what is waiting, in place of any earlier one that was not sent. More live jobs than one report
   * may name go in several reports, in a row; the hub answers each id on its own, so the split changes nothing for it.
   */
  report(jobIds: string[]): void {
    this.events = this.events.filter((e) => e.type !== "report");
    const reports: UpEvent[] = [];
    for (let at = 0; at === 0 || at < jobIds.length; at += MAX_REPORTED_JOBS) {
      reports.push({ type: "report", jobIds: jobIds.slice(at, at + MAX_REPORTED_JOBS) });
    }
    this.events.unshift(...reports);
  }

  /** The batch to send now: the one in flight, or a new one from the waiting events; undefined when there is nothing. */
  next(): FrozenBatch | undefined {
    if (this.inflight) return this.inflight;
    if (this.events.length === 0) return undefined;
    const taken: UpEvent[] = [];
    let bytes = 0;
    let output = 0;
    while (this.events.length > 0 && taken.length < MAX_EVENTS_PER_BATCH) {
      const event = this.events[0] as UpEvent;
      const size = EVENT_OVERHEAD_BYTES + (event.type === "output" ? event.data.length : event.type === "report" ? event.jobIds.length * 70 : 0);
      if (taken.length > 0 && bytes + size > BATCH_TARGET_BYTES) break;
      this.events.shift();
      taken.push(event);
      bytes += size;
      if (event.type === "output") output += Buffer.byteLength(event.data, "base64");
    }
    const seq = this.nextSeq++;
    this.inflight = { seq, body: "", events: taken, outputBytes: output };
    this.encode(this.inflight);
    return this.inflight;
  }

  /** The batch was acknowledged (or an answer that says it was applied before). */
  acknowledged(): void {
    if (!this.inflight) return;
    this.held -= this.inflight.outputBytes;
    this.inflight = undefined;
  }

  /** The batch in flight cannot be applied as it is, and repeating it would not help: it is dropped. */
  discard(): void {
    this.acknowledged();
    // The sequence number was never applied, so the next batch takes it.
    this.nextSeq -= 1;
  }

  /** Alfred expects this number: the batch in flight takes it, and the ones after follow. */
  renumber(seq: number): void {
    if (!this.inflight) return;
    this.inflight.seq = seq;
    this.nextSeq = seq + 1;
    this.encode(this.inflight);
  }

  /** A new boot id and numbering from 1; the batch in flight keeps its events under the new id. */
  restartBoot(): void {
    this.bootId = newBootId();
    this.nextSeq = 1;
    if (this.inflight) {
      this.inflight.seq = this.nextSeq++;
      this.encode(this.inflight);
    }
  }

  private encode(batch: FrozenBatch): void {
    batch.body = JSON.stringify({ bootId: this.bootId, seq: batch.seq, events: batch.events });
  }
}
