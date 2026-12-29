import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { MAX_BACKGROUND_RUNS } from "../../agent/config.ts";
import { Budget, type BudgetAttempt } from "../budget/index.ts";
import type { Receipt } from "../initiative/index.ts";
import type { Assignment, Choice, ModelPolicy, ModelRequest, Outcome, PublicFact } from "../models/index.ts";
import { plain } from "../operations/records.ts";
import { destinations } from "../turn/runtime.ts";
import { openRuntime } from "./pi.ts";
import { Approval, Parent, Text, openStore, type Grant } from "./store.ts";

export type { Grant, Receipt };

interface Options {
  db: DatabaseSync;
  budget: Budget;
  models: ModelPolicy;
  directory: string;
  parent: Assignment;
  runCapMicros: number;
  now(this: void): Date;
  current(this: void): boolean;
  grant(this: void, id: string): Grant | undefined;
  choice(this: void, id: string, role: Assignment["role"]): Choice | undefined;
  invoke(this: void, request: ModelRequest, attemptId: string, signal: AbortSignal): Promise<Receipt>;
}

interface Job {
  id: string;
  maxMicros: number;
  grant?: Grant;
  answer?: string;
  interrupted?: boolean;
}

const Report = z.strictObject({ kind: z.literal("report"), text: Text });
const Answer = z.strictObject({ kind: z.literal("answer"), text: Text });
type Store = ReturnType<typeof openStore>;
type Runtime = Awaited<ReturnType<typeof openRuntime>>;

function selected(choice: Choice | undefined, kind: "text" | "project") {
  if (!choice) return;
  const destination = destinations.find(item => item.model === choice.model && item.provider === choice.provider);
  if (!destination) return;
  const expected: Choice = { ...destination, disclose: [kind] };
  if (isDeepStrictEqual(choice, expected)) return expected;
}

export class Background {
  readonly #options: Options;
  readonly #store: Store;
  readonly #runtime: Runtime;
  readonly #primary: Choice;
  readonly #waiting = new Map<string, PromiseWithResolvers<void>>();
  readonly #running = new Set<string>();
  readonly #pending = new Map<string, BudgetAttempt>();
  #foreground?: Job;
  #closed = false;

  private constructor(options: Options, store: Store, runtime: Runtime, primary: Choice) {
    this.#options = options;
    this.#store = store;
    this.#runtime = runtime;
    this.#primary = primary;
  }

  static async open(options: Options) {
    const { db, directory, current, choice } = options;
    const parent = Parent.parse(options.parent);
    const runCapMicros = z.int().positive().parse(options.runCapMicros);
    if (!current()) throw new Error("Background unavailable");
    const primary = selected(choice(parent.turn, "primary"), "text");
    if (!primary || !current()) throw new Error("Missing primary selection");
    const budget = new Budget(db, options.budget);
    const store = openStore(db, budget, parent, runCapMicros, primary);
    try {
      store.recover();
      const runtime = await openRuntime(directory, { id: parent.turn, ...primary });
      return new Background({ ...options, parent, budget, runCapMicros }, store, runtime, primary);
    } catch (error) {
      store.release();
      throw error;
    }
  }

  #current() {
    const { current } = this.#options;
    return !this.#closed && this.#store.current() && current() === true && !this.#closed;
  }

  #check(caller: Assignment) {
    if (!plain(caller) || !isDeepStrictEqual(caller, this.#options.parent) || !this.#current()) {
      throw new Error("Background unavailable");
    }
  }

  #authorized(input?: Grant) {
    const { parent, grant, choice, now, models } = this.#options;
    if (!this.#current() || !isDeepStrictEqual(choice(parent.turn, "primary"), this.#primary)) return false;
    const primary = models.inspect(parent);
    if (primary && !isDeepStrictEqual(primary.choice, this.#primary)) return false;
    if (!input) return this.#current();
    const target = selected(choice(input.grantId, input.role), "project");
    return !!target && target.provider === input.provider && target.model === input.model &&
      now().getTime() < input.expiresAt && isDeepStrictEqual(grant(input.grantId), input) && this.#current();
  }

  submit(caller: Assignment, input: unknown) {
    this.#check(caller);
    if (!plain(input) || !plain(input.parent)) throw new Error("Invalid background grant");
    const grant = Approval.parse(input);
    if (!isDeepStrictEqual(grant.parent, this.#options.parent)) throw new Error("Unrelated background parent");
    const previous = this.#store.previous(grant);
    if (previous) return previous;
    if (!this.#authorized(grant)) throw new Error("Background denied");
    const id = this.#store.add(grant);
    this.#waiting.set(id, Promise.withResolvers<void>());
    this.#pump();
    return id;
  }

  list(caller: Assignment) {
    this.#check(caller);
    return this.#store.list();
  }

  async wait(caller: Assignment, id: string) {
    this.#check(caller);
    await this.#waiting.get(id)?.promise;
    this.#check(caller);
    return this.#store.read(id);
  }

  async stop(caller: Assignment, id: string) {
    this.#check(caller);
    if (!this.#store.stop(id, "cancelled")) return false;
    if (this.#running.has(id)) {
      await this.#runtime.stop(id);
      await this.#waiting.get(id)?.promise;
    } else {
      this.#finished(id);
    }
    return true;
  }

  #finished(id: string) {
    this.#running.delete(id);
    this.#waiting.get(id)?.resolve();
    this.#waiting.delete(id);
  }

  #pump() {
    while (!this.#closed && this.#store.current() && this.#running.size < MAX_BACKGROUND_RUNS) {
      const next = this.#store.start();
      if (!next) return;
      const { id, grant } = next;
      this.#running.add(id);
      void this.#run({ id, grant, maxMicros: grant.maxMicros }).finally(() => {
        this.#finished(id);
        this.#pump();
      });
    }
  }

  async #run(job: Job) {
    const { id, grant } = job;
    if (!grant) throw new Error("Missing delegation");
    try {
      if (!this.#authorized(grant)) {
        this.#store.stop(id, "withdrawn");
        return;
      }
      if (this.#store.read(id).status !== "starting") return;
      const { provider, model, brief } = grant;
      const completed = await this.#runtime.child({ id, provider, model }, signal => this.#attempt(job, brief, signal));
      if (this.#closed || !this.#store.current()) return;
      if (!this.#authorized(grant)) {
        this.#store.stop(id, "withdrawn");
        return;
      }
      const { attemptId, actualMicros } = this.#store.read(id);
      if (completed && job.answer && actualMicros !== null) {
        this.#store.finish(id, "done", job.answer);
        return;
      }
      const { budget, parent } = this.#options;
      const charge = attemptId && budget.inspect(parent.principal, attemptId);
      this.#store.finish(id, charge && charge.status === "unresolved" ? "unresolved" : "blocked");
    } catch {
      if (!this.#closed && this.#store.current()) this.#store.finish(id, "uncertain");
    }
  }

  async foreground(caller: Assignment, text: string, maxMicros: number) {
    this.#check(caller);
    Text.parse(text);
    z.int().positive().parse(maxMicros);
    if (!this.#authorized() || !this.#store.foreground(maxMicros)) return "blocked";
    const job: Job = { id: caller.turn, maxMicros };
    this.#foreground = job;
    this.#waiting.set(job.id, Promise.withResolvers<void>());
    try {
      const completed = await this.#runtime.foreground(signal => this.#attempt(job, text, signal));
      if (this.#closed || job.interrupted || !this.#authorized()) return "stopped";
      return completed && job.answer ? "done" : "blocked";
    } finally {
      this.#foreground = undefined;
      this.#finished(job.id);
    }
  }

  async interrupt(caller: Assignment) {
    this.#check(caller);
    if (this.#foreground) this.#foreground.interrupted = true;
    await this.#runtime.interrupt();
  }

  #active(job: Job, signal: AbortSignal) {
    if (signal.aborted || !this.#authorized(job.grant) || job.interrupted) return false;
    if (!job.grant) return this.#foreground === job;
    const { status } = this.#store.read(job.id);
    return status === "starting" || status === "running";
  }

  async #attempt(job: Job, text: string, signal: AbortSignal) {
    if (!this.#active(job, signal)) return;
    const { parent, models } = this.#options;
    const { grant, id } = job;
    const assignment: Assignment = grant ? { ...parent, role: grant.role, turn: id } : parent;
    const { provider, model } = grant ?? this.#primary;
    const choice: Choice = { provider, model, disclose: [grant ? "project" : "text"] };
    const pinned = models.inspect(assignment);
    if (!pinned) {
      const proposal = models.propose(assignment, choice, grant?.expiresAt ?? Number.MAX_SAFE_INTEGER);
      if (!models.ownerDecision(proposal, "accept")) return;
    } else if (!isDeepStrictEqual(pinned.choice, choice)) return;
    const fact: PublicFact = grant
      ? { kind: "project", ref: "brief." + id, text }
      : { kind: "text", ref: "request." + id, speaker: "owner", text };
    const response = await models.attempt(assignment, [{ provider, model, assignment, fact }], {
      provider, model, capabilities: ["text"],
      invoke: (request, attemptId) => this.#dispatch(job, request, attemptId, signal),
    });
    if (!response.answer || !this.#active(job, signal)) return;
    job.answer = response.answer;
    return job.answer;
  }

  async #dispatch(job: Job, request: ModelRequest, attemptId: string, signal: AbortSignal): Promise<Outcome> {
    const { budget, parent, runCapMicros } = this.#options;
    const attempt: BudgetAttempt = {
      attemptId, ownerId: parent.principal, runId: parent.turn, model: request.model, runCapMicros,
      purpose: job.grant ? "background." + job.id : "chat", maxMicros: job.maxMicros,
    };
    const failed = { kind: "transport" } as const;
    if (!this.#active(job, signal) || !this.#store.admit(job.id, attemptId) || !budget.reserve(attempt)) return failed;
    let phase: "held" | "dispatched" | "invoked" = "held";
    try {
      if (!this.#active(job, signal) || !budget.dispatch(attempt)) return failed;
      phase = "dispatched";
      if (!this.#active(job, signal) || (job.grant && !this.#store.running(job.id, attemptId))) return failed;
      const cancelled = Promise.withResolvers<void>();
      const cancel = () => cancelled.resolve();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.#pending.set(attemptId, attempt);
        phase = "invoked";
        const response = this.#receipt(attempt, request, signal);
        const result = await Promise.race([response, cancelled.promise]);
        const schema = job.grant ? Report : Answer;
        const answer = schema.safeParse(result).data;
        if (answer) return { kind: "answer", text: answer.text };
        return failed;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } finally {
      if (phase === "held") budget.release(attempt);
      if (phase === "dispatched") budget.settle(attempt, 0);
    }
  }

  async #receipt(attempt: BudgetAttempt, request: ModelRequest, signal: AbortSignal) {
    const { budget, invoke } = this.#options;
    let receipt: Receipt | undefined;
    try {
      receipt = await invoke(request, attempt.attemptId, signal);
    } catch {
      receipt = undefined;
    }
    if (this.#closed || !this.#store.current()) return;
    const state = budget.settle(attempt, receipt?.micros ?? null);
    this.#pending.delete(attempt.attemptId);
    if (state === "settled") return receipt?.result;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const { budget } = this.#options;
    for (const id of this.#waiting.keys()) {
      if (!this.#running.has(id) && id !== this.#foreground?.id) this.#finished(id);
    }
    const active = [...this.#waiting.values()];
    try {
      if (this.#store.current()) {
        this.#store.shutdown();
        for (const attempt of this.#pending.values()) {
          const charge = budget.inspect(attempt.ownerId, attempt.attemptId);
          if (charge?.status === "settled" || charge?.status === "unresolved") continue;
          budget.settle(attempt, null);
        }
      }
    } finally {
      try {
        await this.#runtime.close();
        await Promise.all(active.map(waiter => waiter.promise));
      } finally {
        if (this.#store.current()) this.#store.release();
      }
    }
  }
}
