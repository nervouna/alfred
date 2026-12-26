import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { QuestionOutcome } from "../../agent/questions.ts";
import { DEFAULT_BOT_ID as bot, QuestionSchema } from "../../api/schema.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { Budget, type BudgetPolicy } from "../budget/index.ts";
import { Journal } from "../journal/index.ts";
import { ModelPolicy, type Assignment, type Choice, type Proposal } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";
import { computerOperations, type ScratchComputer } from "./computer.ts";
import { dispatch } from "./dispatch.ts";
import { History } from "./history.ts";
import { destinations, type Runtime, type TurnHost } from "./runtime.ts";

export interface HomeOptions {
  directory: string;
  token: string;
  policy: BudgetPolicy;
  runCapMicros: number;
  computer: ScratchComputer;
  runtime: Runtime;
}

type State = NonNullable<ReturnType<Journal["get"]>>["state"];

function writer(directory: string) {
  if (!isAbsolute(directory) || (statSync(directory).mode & 0o077)) throw new Error("Private scratch directory required");
  const lock = new DatabaseSync(join(directory, "writer.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock.close();
    throw new Error("Home in use");
  }
}

function operationId(runId: string) {
  return "write." + runId;
}

export class TurnHome {
  readonly #options: HomeOptions;
  readonly #devices: DeviceStore;
  readonly #owner = "owner";
  readonly #device: string;
  readonly #connections: DatabaseSync[] = [];
  readonly #core: DatabaseSync;
  readonly #journal: Journal;
  readonly #models: ModelPolicy;
  readonly #history: History;
  readonly #budget: Budget;
  readonly #listeners = new Set<(runId: string, delta: string) => void>();
  readonly #tasks = new Set<Promise<unknown>>();
  #closing?: Promise<void>;
  #active?: { runId: string; controller: AbortController; work: Promise<State> };

  constructor(options: HomeOptions) {
    const { directory } = options;
    this.#options = { ...options, computer: { ...options.computer } };
    this.#connections.push(writer(directory));
    try {
      this.#devices = new DeviceStore(join(directory, "devices"));
      const owner = this.#devices.authenticate(options.token);
      if (!owner || owner.role) throw new Error("Paired owner required");
      this.#device = owner.id;
      const commands = new DatabaseSync(join(directory, "commands.sqlite"));
      this.#connections.push(commands);
      this.#journal = new Journal(commands);
      this.#core = new DatabaseSync(join(directory, "core.sqlite"));
      this.#connections.push(this.#core);
      this.#models = new ModelPolicy(this.#core);
      this.#history = new History(this.#core);
      this.#budget = new Budget(this.#core, options.policy);
      mkdirSync(join(directory, "engines"), { mode: 0o700, recursive: true });
    } catch (error) {
      this.#release();
      throw error;
    }
  }

  #release() {
    this.#listeners.clear();
    for (const db of this.#connections.reverse()) db.close();
  }

  #authorize() {
    if (!this.#authorized()) throw new Error("Owner session closed");
  }

  #authorized() {
    if (this.#closing) return false;
    const owner = this.#devices.authenticate(this.#options.token);
    return owner?.id === this.#device && !owner.role;
  }

  #credentialCheck() {
    this.#authorize();
    const width = this.#options.token.length;
    const hashes = new Set(this.#devices.list().map((device) => device.tokenSha256));
    return (value: string) => {
      if (value.length < width) return false;
      for (const word of value.split(/[^A-Za-z0-9_-]+/)) {
        for (let end = width; end <= word.length; end++) {
          const candidate = word.slice(end - width, end);
          const hash = createHash("sha256").update(candidate).digest("hex");
          if (hashes.has(hash)) return true;
        }
      }
      return false;
    };
  }

  containsCredential(value: string) {
    const check = this.#credentialCheck();
    return check(value);
  }

  #track<T>(task: Promise<T>) {
    this.#tasks.add(task);
    return task.finally(() => this.#tasks.delete(task));
  }

  #run(runId: string) {
    const run = this.#journal.get(this.#owner, bot, runId);
    if (!run) throw new Error("Unknown run");
    return run;
  }

  #assignment(runId: string): Assignment {
    return { principal: this.#owner, bot, conversation: bot, role: "primary", turn: runId };
  }

  #operations(runId: string, signal?: AbortSignal) {
    const { directory, computer } = this.#options;
    return computerOperations(this.#core, {
      directory, computer, devices: this.#devices, principal: this.#owner, runId, signal,
      authenticatedOwner: () => this.#authorized(),
      approver: () => this.#history.devices(runId).answer,
      active: () => {
        const state = this.#run(runId).state;
        return !this.#closing && (state === "running" || state === "waiting");
      },
    });
  }

  submit({ clientId, text }: { clientId: string; text: string }) {
    this.#authorize();
    const events = this.events(0);
    const last = events.at(-1);
    if (last && !events.some((event) => event.clientId === clientId)) {
      const terminal = last.kind === "done" || last.kind === "failed" || last.kind === "stopped";
      const uncertain = this.#operations(last.runId).inspect(operationId(last.runId))?.outcome === "uncertain";
      if (!terminal || uncertain) return { status: "conflict" } as const;
    }
    const admission = this.#journal.admit(this.#owner, { type: "message.send", clientId, text });
    if (admission.status === "accepted") this.#history.audit(admission.receipt.runId, "submit", this.#device);
    return admission;
  }

  events(after: number) {
    this.#authorize();
    return this.#journal.readAfter(this.#owner, bot, after, Number.MAX_SAFE_INTEGER);
  }

  subscribe(listener: (runId: string, delta: string) => void) {
    this.#authorize();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  inspect(runId: string) {
    this.#authorize();
    const { pending, state } = this.#run(runId);
    const operation = this.#operations(runId).inspect(operationId(runId));
    const card = pending?.decisionId === operationId(runId) && operation?.outcome === "waiting"
      ? QuestionSchema.parse(JSON.parse(pending.text)) : undefined;
    const model = this.#models.inspect(this.#assignment(runId));
    const spend = this.#budget.report(this.#owner, runId);
    const attempts = this.#history.attempts(runId).map((id) => this.#budget.inspect(this.#owner, id));
    return { pending, state, operation, card, model, spend, attempts, devices: this.#history.devices(runId) };
  }

  readAllowed(runId: string, filePath: string) {
    this.#authorize();
    const operations = this.#operations(runId, new AbortController().signal);
    return operations.checkRead({ name: "Read", input: { file_path: filePath } });
  }

  offer(runId: string, choice: Choice) {
    this.#authorize();
    const { state, model } = this.inspect(runId);
    if (model?.choice || (state !== "accepted" && state !== "waiting")) throw new Error("Turn already pinned");
    if (!destinations.some((item) => item.provider === choice.provider && item.model === choice.model)) {
      throw new Error("Unsupported destination");
    }
    return this.#models.propose(this.#assignment(runId), choice, Date.now() + 600_000);
  }

  approve(proposal: Proposal) {
    this.#authorize();
    const runId = proposal.assignment.turn;
    if (!isDeepStrictEqual(proposal.assignment, this.#assignment(runId))) return false;
    const { state, pending } = this.#run(runId);
    if (state !== "accepted" && pending?.text !== "missing-selection") return false;
    return this.#models.ownerDecision(proposal, "accept");
  }

  answer(runId: string, id: string, outcome: QuestionOutcome) {
    this.#authorize();
    if (id !== operationId(runId) || this.#run(runId).pending?.decisionId !== id) return false;
    const operations = this.#operations(runId);
    const call = this.#history.call(runId);
    if (!call || operations.inspect(id)?.outcome !== "waiting") return false;
    const authority = this.#operations(runId, new AbortController().signal);
    const decision = authority.answer(id, call, outcome);
    const stored = operations.inspect(id);
    if (!stored || stored.outcome === "waiting" || stored.outcome !== decision.outcome) return false;
    this.#history.audit(runId, "answer", this.#device);
    return true;
  }

  exclude(runId: string, id: string) {
    this.#authorize();
    const { pending } = this.#run(runId);
    if (pending?.decisionId !== id || !id.startsWith("exclude." + runId + ".answer.")) return false;
    return this.#journal.resume(this.#owner, runId, id).status === "applied";
  }

  retry(runId: string, id: string) {
    const { pending, model, operation } = this.inspect(runId);
    if (operation && ["waiting", "approved", "uncertain"].includes(operation.outcome)) return false;
    if (pending?.text !== "refusal" || pending.decisionId !== id) return false;
    if (model?.status !== "blocked" || model.id !== id || model.reason !== "refusal") return false;
    return this.#journal.resume(this.#owner, runId, id).status === "applied";
  }

  async reconcile(runId: string) {
    this.#authorize();
    if (this.#active || this.#tasks.size) throw new Error("Turn busy");
    return this.#track(this.#operations(runId).reconcile(operationId(runId)));
  }

  #block(runId: string, reason: string, id = "review." + runId) {
    if (this.#run(runId).state === "running") this.#journal.wait(this.#owner, runId, id, reason);
  }

  #record(runId: string, result: OperationResult) {
    if (result.outcome === "uncertain") return this.#block(runId, "Write uncertain", "receipt." + runId);
    const saved = this.#journal.append(this.#owner, runId, "tool", JSON.stringify(result));
    if (!("event" in saved)) throw new Error("Tool record missing");
    this.#history.verified(this.#owner, saved.event, result);
  }

  #host(runId: string, choice: Choice, signal: AbortSignal): TurnHost {
    const { directory, runCapMicros } = this.#options;
    const assignment = this.#assignment(runId);
    const operations = this.#operations(runId, signal);
    const facts = this.#operations(runId);
    const id = operationId(runId);
    const progress = this.#journal.readAfter(this.#owner, bot, 0, Number.MAX_SAFE_INTEGER);
    const retries = progress.filter((event) =>
      event.runId === runId && event.kind === "resumed" && event.decisionId !== id && event.decisionId !== "receipt." + runId);
    const requestId = runId + "." + retries.length;
    const active = () => this.#active?.controller.signal === signal && !signal.aborted &&
      this.#authorized() && this.#run(runId).state === "running";
    const block = (reason: string, decision?: string) => this.#block(runId, reason, decision);
    const turn = {
      history: this.#history, models: this.#models, budget: this.#budget,
      assignment, choice, requestId, runCapMicros, active, block, events: () => this.events(0),
      credentialCheck: () => this.#credentialCheck(),
      operation: (run: string) => this.#operations(run).inspect(operationId(run)),
    };
    return {
      requestId, directory: join(directory, "engines"), destination: { provider: choice.provider, model: choice.model },
      signal, wake: facts.inspect(id)?.outcome !== "waiting" && !!this.#history.devices(runId).answer,
      dispatch: (target, call) => dispatch(turn, target, call),
      stream: (piece) => {
        if (!active()) return;
        for (const listener of this.#listeners) {
          try { listener(runId, piece); } catch { this.#listeners.delete(listener); }
        }
      },
      write: async (input, actor) => {
        const refused = { operationId: id, outcome: "refused", bytes: 0 } as const;
        if (actor !== "main" || !active()) return refused;
        const call = this.#history.call(runId);
        if (!call || !isDeepStrictEqual(call.input, input)) return refused;
        const retained = facts.inspect(id);
        if (!retained || retained.outcome === "waiting") {
          const result = operations.propose(id, call);
          if (result.card) {
            this.#journal.wait(this.#owner, runId, id, JSON.stringify(result.card));
            return { operationId: id, outcome: "waiting", bytes: 0 };
          }
          if (!retained || result.outcome === "refused") {
            if (retained) facts.stop(id);
            block("Write refused");
            return refused;
          }
        }
        const result = await operations.execute(id, call);
        if (active()) {
          if (facts.inspect(id)?.outcome !== result.outcome) {
            block("Authorization unavailable");
            return refused;
          }
          this.#record(runId, result);
        }
        return result;
      },
    };
  }

  async #advance(runId: string, signal: AbortSignal): Promise<State> {
    const assignment = this.#assignment(runId);
    const id = operationId(runId);
    const { state, pending, intent } = this.#run(runId);
    if (state === "done" || state === "failed" || state === "stopped") return state;
    if (state === "accepted") this.#journal.claim(this.#owner, runId);
    const events = this.events(0);
    const claimed = events.find((event) => event.runId === runId && event.kind === "claimed");
    if (!claimed) throw new Error("Turn not claimed");
    this.#history.request(this.#owner, claimed, intent.text);
    const model = this.#models.pin(assignment);
    const operation = this.#operations(runId).inspect(id);
    if (pending) {
      const selected = pending.text === "missing-selection" && model.choice;
      const decided = pending.decisionId === id && operation && operation.outcome !== "waiting";
      const reconciled = pending.decisionId === "receipt." + runId && (operation?.outcome === "written" || operation?.outcome === "failed");
      if (!selected && !decided && !reconciled) return "waiting";
      this.#journal.resume(this.#owner, runId, pending.decisionId);
    }
    if (operation?.outcome === "approved" && !this.#history.devices(runId).answer) {
      this.#block(runId, "Approval evidence missing");
      return "waiting";
    }
    const spend = this.#budget.report(this.#owner, runId);
    const missing = this.#history.attempts(runId).some((attemptId) => {
      const charge = this.#budget.inspect(this.#owner, attemptId);
      return !charge || charge.runId !== runId || charge.model !== model.choice?.model || charge.status !== "settled";
    });
    if (spend.pending.length || spend.needsRecovery || missing) {
      this.#block(runId, "Unknown charge");
      return "waiting";
    }
    if (model.status !== "ready") {
      const approved = this.events(0).some((event) =>
        event.runId === runId && event.kind === "resumed" && event.decisionId === model.id);
      if (!approved || !this.#models.resume(assignment, model.id)) {
        this.#block(runId, model.status === "blocked" ? model.reason : "Interrupted model", model.id);
        return "waiting";
      }
    }
    if (!model.choice) throw new Error("Missing selection");
    if (operation && !["waiting", "approved"].includes(operation.outcome)) {
      this.#record(runId, operation);
      if (operation.outcome === "uncertain") return "waiting";
    }
    const host = this.#host(runId, model.choice, signal);
    const result = await this.#options.runtime.drive(host);
    const current = this.#run(runId).state;
    if (current !== "running") return current;
    const receipt = this.#history.result(host.requestId);
    if (!signal.aborted && this.#authorized() && result.kind === "answer" && result.text === receipt?.text) {
      this.#journal.settle(this.#owner, runId, "done", result.text);
    } else {
      this.#block(runId, "Interrupted turn");
    }
    return this.#run(runId).state;
  }

  drive(runId: string): Promise<State> {
    this.#authorize();
    if (this.#active?.runId === runId) return this.#active.work;
    if (this.#active || this.#tasks.size) throw new Error("Turn busy");
    const controller = new AbortController();
    const work = Promise.resolve().then(() => this.#advance(runId, controller.signal)).catch(() => {
      this.#block(runId, "Interrupted turn");
      return this.#run(runId).state;
    }).then(async (state) => {
      if (this.#run(runId).state !== "stopped") return state;
      await this.#abort(runId);
      return "stopped" as const;
    }).finally(() => { this.#active = undefined; });
    this.#active = { runId, controller, work };
    return work;
  }

  async stop(runId: string) {
    this.#authorize();
    if (this.#journal.stop(this.#owner, runId).status !== "applied") return false;
    this.#operations(runId).stop(operationId(runId));
    if (this.#active?.runId === runId) {
      this.#active.controller.abort();
      await this.#active.work;
    } else {
      await this.#track(this.#abort(runId));
    }
    return true;
  }

  async #abort(runId: string) {
    this.#operations(runId).stop(operationId(runId));
    const model = this.#models.inspect(this.#assignment(runId));
    if (model?.choice) await this.#options.runtime.abort(this.#host(runId, model.choice, AbortSignal.abort()));
  }

  close(): Promise<void> {
    this.#closing ??= this.#shutdown();
    return this.#closing;
  }

  async #shutdown() {
    this.#active?.controller.abort();
    try {
      await Promise.allSettled([...this.#tasks, this.#active?.work]);
    } finally {
      this.#release();
    }
  }
}
