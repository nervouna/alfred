import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { QuestionOutcome } from "../../agent/questions.ts";
import type { Question } from "../../api/schema.ts";
import { allowedRead, authorized, cardFor, currentRun, decision, Id, Intent, owns, type OperationRun, writeCall } from "./policy.ts";
import { matchingReceipt, type Operation, OperationStore, type WriteReceipt } from "./store.ts";

export type { OperationRun, WriteReceipt };

type WriteKey = Readonly<Pick<WriteReceipt, "operationId" | "intentId" | "computerId">>;

export type WriteRequest = WriteKey & Readonly<{
  profile: "operate";
  grantRevision: number;
  botId: string;
  path: string;
  content: string;
}>;

export interface OperationHost {
  workspace: string;
  current: () => OperationRun | undefined;
  now?: () => number;
  dispatch: (write: WriteRequest) => Promise<WriteReceipt | undefined>;
  lookup?: (key: WriteKey) => Promise<WriteReceipt | undefined>;
}

export interface OperationResult {
  operationId: string;
  outcome: Exclude<Operation["phase"], "interrupted">;
  bytes: number;
}

const LIFETIME_MS = 10 * 60 * 1000;

function refused(id: string): OperationResult {
  return { operationId: Id.safeParse(id).data ?? "", outcome: "refused", bytes: 0 };
}

function result(operation: Operation): OperationResult {
  const { intent, phase, receipt } = operation;
  return { operationId: intent.operationId, outcome: phase === "interrupted" ? "uncertain" : phase, bytes: receipt?.bytes ?? 0 };
}

function retained(operation: Operation, call: unknown): OperationResult {
  if (!isDeepStrictEqual(writeCall(call), operation.intent.call)) return refused(operation.intent.operationId);
  return result(operation);
}

function key({ intent, intentId }: Operation): WriteKey {
  return { operationId: intent.operationId, intentId, computerId: intent.call.input.computer };
}

export class HomeOperations {
  readonly #store: OperationStore;
  readonly #host: OperationHost;

  constructor(db: DatabaseSync, host: OperationHost) {
    this.#store = new OperationStore(db);
    this.#host = host;
  }

  checkRead(call: unknown): boolean {
    return allowedRead(this.#host.workspace, currentRun(this.#host.current), call);
  }

  propose(id: string, call: unknown): OperationResult & { card?: Question } {
    const write = writeCall(call);
    if (!Id.safeParse(id).success || !write) return refused(id);
    return this.#store.transaction(() => {
      const run = currentRun(this.#host.current);
      if (!run?.computer || !authorized(run, write.input.computer)) return refused(id);
      const previous = this.#store.get(id);
      if (previous) {
        if (!owns(run, previous.intent) || !isDeepStrictEqual(write, previous.intent.call)) return refused(id);
        if (previous.phase !== "waiting" && previous.phase !== "approved") return result(previous);
        const stale = this.#refusal(previous, write, run);
        if (stale) return result(this.#store.transition(previous, stale));
        if (previous.phase === "approved") return result(previous);
        return { ...result(previous), card: previous.card };
      }
      const intent = Intent.parse({
        operationId: id,
        principal: run.principal,
        conversationId: run.conversationId,
        runId: run.runId,
        botId: run.botId,
        actor: run.actor,
        profile: run.computer.profile,
        grantRevision: run.computer.grantRevision,
        expiresAt: this.#now() + LIFETIME_MS,
        call: write,
      });
      const card = cardFor(intent);
      if (!card) return refused(id);
      return { ...result(this.#store.insert(intent, card)), card };
    });
  }

  answer(id: string, call: unknown, answer: QuestionOutcome): OperationResult {
    return this.#store.transaction(() => {
      const run = currentRun(this.#host.current);
      const operation = this.#owned(id, run);
      if (!operation) return refused(id);
      if (operation.phase !== "waiting") return retained(operation, call);
      const stale = this.#refusal(operation, call, run);
      if (stale) return result(this.#store.transition(operation, stale));
      const tap = decision(operation.card, answer);
      if (tap === "confirm") return result(this.#store.transition(operation, "approved", tap));
      return result(this.#store.transition(operation, tap === "decline" ? "declined" : "refused", tap));
    });
  }

  async execute(id: string, call: unknown): Promise<OperationResult> {
    const claim = this.#store.transaction(() => {
      const run = currentRun(this.#host.current);
      const operation = this.#owned(id, run);
      if (!operation) return refused(id);
      if (operation.phase !== "approved") return retained(operation, call);
      const stale = this.#refusal(operation, call, run);
      if (stale) return result(this.#store.transition(operation, stale));
      return this.#store.transition(operation, "uncertain");
    });
    if ("outcome" in claim) return claim;
    try {
      const send = this.#store.transaction(() => {
        const operation = this.#store.get(id);
        if (!operation || operation.intentId !== claim.intentId) return result(claim);
        if (operation.phase !== "uncertain") return result(operation);
        const { intent } = operation;
        const request = Object.freeze({
          ...key(operation),
          botId: intent.botId,
          profile: intent.profile,
          grantRevision: intent.grantRevision,
          path: intent.call.input.path,
          content: intent.call.input.content,
        });
        const stale = this.#refusal(operation, call, currentRun(this.#host.current));
        if (stale) return result(this.#store.transition(operation, stale));
        return { pending: this.#host.dispatch(request).catch(() => undefined) };
      });
      if ("pending" in send) return this.#complete(claim, await send.pending, false);
      return send;
    } catch {
      return this.#latest(claim);
    }
  }

  stop(id: string): OperationResult {
    return this.#store.transaction(() => {
      const operation = this.#owned(id, currentRun(this.#host.current));
      if (!operation) return refused(id);
      if (operation.phase === "waiting" || operation.phase === "approved") return result(this.#store.transition(operation, "stopped"));
      if (operation.phase === "uncertain") return result(this.#store.transition(operation, "interrupted"));
      return result(operation);
    });
  }

  inspect(id: string): OperationResult | undefined {
    return this.#store.transaction(() => {
      const operation = this.#owned(id, currentRun(this.#host.current));
      if (operation) return result(operation);
    });
  }

  unresolved(): OperationResult[] {
    const run = currentRun(this.#host.current);
    return this.#store.transaction(() => this.#store.unresolved().filter((op) => owns(run, op.intent)).map(result));
  }

  async reconcile(id: string): Promise<OperationResult> {
    const operation = this.#store.transaction(() => this.#owned(id, currentRun(this.#host.current)));
    if (!operation) return refused(id);
    if (operation.phase !== "uncertain" && operation.phase !== "interrupted") return result(operation);
    if (!this.#host.lookup) return result(operation);
    try {
      const receipt = await this.#host.lookup(Object.freeze(key(operation)));
      return this.#complete(operation, receipt, true);
    } catch {
      return this.#latest(operation);
    }
  }

  #latest(start: Operation): OperationResult {
    try {
      const current = this.#store.transaction(() => this.#store.get(start.intent.operationId));
      return result(current?.intentId === start.intentId ? current : start);
    } catch {
      return result(start);
    }
  }

  #complete(start: Operation, receipt: WriteReceipt | undefined, reconciliation: boolean): OperationResult {
    return this.#store.transaction(() => {
      const operation = this.#store.get(start.intent.operationId);
      if (!operation || operation.intentId !== start.intentId) return result(start);
      if (operation.phase !== "uncertain" && !(reconciliation && operation.phase === "interrupted")) return result(operation);
      const match = matchingReceipt(operation, receipt);
      if (!match) return result(operation);
      return result(this.#store.settle(operation, match));
    });
  }

  #owned(id: string, run: OperationRun | undefined) {
    if (!Id.safeParse(id).success) return;
    const operation = this.#store.get(id);
    if (operation && owns(run, operation.intent)) return operation;
  }

  #now() {
    const now = this.#host.now?.() ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error();
    return now;
  }

  #refusal({ intent }: Operation, call: unknown, run: OperationRun | undefined) {
    if (!owns(run, intent) || !authorized(run, intent.call.input.computer)) return "refused";
    if (run?.computer?.grantRevision !== intent.grantRevision || !isDeepStrictEqual(writeCall(call), intent.call)) return "refused";
    if (this.#now() >= intent.expiresAt) return "expired";
  }
}
