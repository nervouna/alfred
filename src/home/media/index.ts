import { addAbortListener } from "node:events";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { Budget } from "../budget/index.ts";
import { decision, plain } from "../operations/policy.ts";
import { admit, available, image, matchesRequest, type Access, type Admitted, type MediaOperation } from "./policy.ts";
import { receive, vacant, type Adapters } from "./staging.ts";
import { MediaStore } from "./store.ts";

export type { MediaGrant, MediaOperation } from "./policy.ts";
export type { ImageDispatch } from "./staging.ts";
export type MediaHost = Access & Adapters;

interface Result {
  status: "settled" | "failed" | "refused" | "uncertain";
  count: number;
  refs: string[];
}

function empty(status: Exclude<Result["status"], "settled">): Result {
  return { status, count: 0, refs: [] };
}

async function interruptible<T>(signal: AbortSignal, start: () => Promise<T>) {
  if (signal.aborted) return;
  const stopped = Promise.withResolvers<undefined>();
  const listener = addAbortListener(signal, () => stopped.resolve(undefined));
  try {
    return await Promise.race([start(), stopped.promise]);
  } catch {
    return undefined;
  } finally {
    listener[Symbol.dispose]();
  }
}

export class HomeMedia {
  readonly #host: MediaHost;
  readonly #selected: MediaHost;
  readonly #admitted?: Admitted;
  readonly #budget: Budget;
  readonly #store: MediaStore;

  constructor(db: DatabaseSync, budget: Budget, host: MediaHost) {
    this.#budget = new Budget(db, budget);
    this.#store = new MediaStore(db);
    this.#host = host;
    this.#selected = { ...host };
    this.#admitted = admit(host);
  }

  #current(admitted: Admitted) {
    const { current, ask, now, generate, save } = this.#selected;
    return this.#host.current === current && this.#host.ask === ask && this.#host.now === now &&
      this.#host.generate === generate && this.#host.save === save && available(this.#host, admitted);
  }

  #charge({ attempt }: Admitted) {
    return this.#budget.inspect(attempt.ownerId, attempt.attemptId);
  }

  async execute(operation: MediaOperation, call: unknown): Promise<Result> {
    const admitted = this.#admitted;
    const { ask, generate, save } = this.#selected;
    const refused = empty("refused");
    if (!admitted || !ask || !(admitted.grant.call.name === image ? generate : save)) return refused;
    try {
      if (!matchesRequest(admitted, operation, call) || !this.#current(admitted) || this.#charge(admitted)) return refused;
      const { signal, operationId } = operation;
      const started = this.#host.now().getTime();
      const current = () => {
        const now = this.#host.now().getTime();
        return now >= started && now < started + 600000 && this.#current(admitted) && !signal.aborted &&
          operation.signal === signal && matchesRequest(admitted, operation, call);
      };
      if (!current() || !this.#store.beginDecision(admitted) || !current()) return refused;
      const answer = await interruptible(signal, () => ask(operationId, structuredClone(admitted.card), signal));
      if (!plain(answer) || Object.keys(answer).length !== 2 || answer.operationId !== operationId ||
          decision(admitted.card, answer.outcome) !== "confirm") return refused;
      if (!current() || !vacant(admitted)) return refused;
      const root = fs.lstatSync(admitted.workspace);
      const active = () => {
        if (!current()) return false;
        const stat = fs.lstatSync(admitted.workspace);
        return stat.isDirectory() && stat.ino === root.ino && stat.dev === root.dev;
      };
      if (!this.#store.claim(admitted)) return refused;
      const { attempt } = admitted;
      let held = false;
      let dispatched = false;
      try {
        held = this.#budget.reserve(attempt);
        if (!held || !active()) return refused;
        dispatched = this.#budget.dispatch(attempt);
        if (!dispatched) return refused;
      } finally {
        if (!dispatched) {
          if (held) this.#budget.release(attempt);
          this.#store.release(admitted, "active");
        }
      }
      return this.#send(admitted, signal, active);
    } catch {
      return refused;
    }
  }

  async #send(admitted: Admitted, signal: AbortSignal, authorized: () => boolean): Promise<Result> {
    const { attempt } = admitted;
    const uncertain = empty("uncertain");
    const current = () => authorized() && this.#charge(admitted)?.status === "dispatched";
    let dispatched = false;
    const dispatch = () => {
      if (!current() || !vacant(admitted)) return false;
      dispatched = this.#store.dispatch(admitted);
      return dispatched && current();
    };
    try {
      if (!current()) return uncertain;
      const receipt = await interruptible(signal, () => receive(admitted, this.#selected, signal, dispatch, current));
      if (!dispatched) return uncertain;
      let actual: number | null = null;
      try {
        if (!receipt || !current()) return uncertain;
        if (receipt.micros > attempt.maxMicros) actual = receipt.micros;
        if (!this.#store.record(admitted, receipt.micros)) return uncertain;
        actual = receipt.micros;
        if (actual <= attempt.maxMicros) this.#store.publish(admitted, receipt.contents, current);
      } finally {
        this.#budget.settle(attempt, actual);
      }
      return this.inspect() ?? uncertain;
    } catch {
      return this.inspect() ?? uncertain;
    }
  }

  inspect(): Result | undefined {
    try {
      const admitted = this.#admitted;
      if (!admitted || !this.#current(admitted)) return;
      const charge = this.#charge(admitted);
      const evidence = this.#store.evidence(admitted);
      if (!evidence || (charge && charge.purpose !== admitted.intentId)) return;
      if (evidence.dispatched === 0) {
        if (evidence.folder !== null || evidence.n !== 0 || evidence.micros !== null || evidence.hasFiles) return empty("uncertain");
        if (!charge || charge.status === "released" || (charge.status === "settled" && charge.actualMicros === 0)) return empty("refused");
        return empty("uncertain");
      }
      if (charge?.status !== "settled" || charge.actualMicros !== evidence.micros) return empty("uncertain");
      const refs = this.#store.references(admitted);
      if (!refs.length) {
        try {
          if (!evidence.hasFiles && vacant(admitted)) return empty("failed");
        } catch {
          return empty("uncertain");
        }
        return empty("uncertain");
      }
      return { status: "settled", count: refs.length, refs };
    } catch {
      return;
    }
  }

  read(ref: string) {
    try {
      const admitted = this.#admitted;
      const result = this.inspect();
      if (!admitted || result?.status !== "settled") return;
      const position = result.refs.indexOf(ref);
      if (position < 0) return;
      const output = this.#store.read(admitted, position, ref);
      if (this.#current(admitted)) return output;
    } catch {
      return;
    }
  }

  reconcile() {
    try {
      const admitted = this.#admitted;
      if (!admitted || !this.#current(admitted)) return false;
      const charge = this.#charge(admitted);
      const evidence = this.#store.evidence(admitted);
      if (!evidence || evidence.previous !== 1 || !this.#current(admitted)) return false;
      if (charge && charge.purpose !== admitted.intentId) return false;
      if (evidence.dispatched === 0) {
        if (evidence.micros !== null || evidence.hasFiles || evidence.folder !== admitted.folder || evidence.n !== admitted.n) return false;
        if (charge?.status === "unresolved") {
          if (charge.actualMicros !== null || (charge.reason !== "held at restart" && charge.reason !== "dispatched at restart")) return false;
          if (this.#budget.reconcile(admitted.attempt, 0) !== "settled") return false;
        }
        return this.#current(admitted) && this.#store.release(admitted, "restart");
      }
      if (charge?.status !== "unresolved" || evidence.dispatched !== 1 || typeof evidence.micros !== "number") return false;
      const interrupted = charge.reason === "dispatched at restart" && charge.actualMicros === null;
      const matching = charge.reason === "receipt interrupted" && charge.actualMicros === evidence.micros;
      if (!interrupted && !matching) return false;
      if (evidence.micros > charge.maxMicros) return this.#budget.settle(admitted.attempt, evidence.micros) === "unresolved";
      return this.#budget.reconcile(admitted.attempt, evidence.micros) === "settled";
    } catch {
      return false;
    }
  }
}
