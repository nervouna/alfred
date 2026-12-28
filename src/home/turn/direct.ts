import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { BotSchema, MessageSendSchema, ModelSchema, type Bot } from "../../api/schema.ts";
import { BotStore } from "../../bots/store.ts";
import type { Budget } from "../budget/index.ts";
import type { Journal, JournalEvent } from "../journal/index.ts";
import type { Assignment, Choice, ModelPolicy, PublicFact } from "../models/index.ts";
import { plain } from "../operations/policy.ts";
import type { deliveryCharge } from "./charge.ts";
import { dispatch } from "./dispatch.ts";
import type { History } from "./history.ts";
import type { piRuntime } from "./pi.ts";
import { digest } from "./read.ts";
import { destinations, type LocalScript, type TurnHost } from "./runtime.ts";
import { safe } from "./search.ts";

const message = z.strictObject({
  type: MessageSendSchema.shape.type, clientId: MessageSendSchema.shape.clientId.refine(safe),
  botId: BotSchema.shape.id, input: z.literal("text"),
  text: MessageSendSchema.shape.text.refine(text => !!text && !text.trimStart().startsWith("/") && safe(text)),
});
export type DirectMessage = z.infer<typeof message>;

export interface DirectDecision {
  command: DirectMessage;
  origin: "paired-app";
  principal: "owner";
  deviceId: string;
  actor: "main";
  attended: true;
  role: "primary";
  scope: "direct-text";
  bot: Bot;
  choice: Choice;
}

export interface DirectHost {
  store: BotStore;
  botId: string;
  tier: Bot["model"];
  choice: Choice;
  current(clientId: string): DirectDecision | undefined;
  script: LocalScript;
}

interface Core {
  directory: string;
  principal: "owner";
  deviceId: string;
  journal: Journal;
  history: History;
  models: ModelPolicy;
  budget: Budget;
  runCapMicros: number;
  now(): number;
  current(): boolean;
  paired(id: string): boolean;
  charge(fact: JournalEvent): ReturnType<typeof deliveryCharge>;
  credentialCheck(): (value: string) => boolean;
}

type Run = NonNullable<ReturnType<Journal["get"]>>;
const answer = z.strictObject({ kind: z.literal("answer"), text: z.string().refine(text => !!text.trim() && safe(text)) });

export function directChat(host: DirectHost, core: Core) {
  const { principal, deviceId, journal, history, models, budget, directory } = core;
  const { botId, tier, store, current, script } = host;
  if (!(store instanceof BotStore) || !BotSchema.shape.id.safeParse(botId).success) throw new Error("Expected a distinct bot");
  const choice = structuredClone(host.choice);
  const db = history.db;
  const listeners = new Set<() => void>();
  db.exec(`CREATE TABLE IF NOT EXISTS direct_turns (
    run TEXT PRIMARY KEY, scope TEXT NOT NULL, binding TEXT NOT NULL, tier TEXT NOT NULL
  ) STRICT`);
  let active: { runId: string; controller: AbortController; closing: PromiseWithResolvers<void>; work: Promise<Run["state"]> } | undefined;

  function authorize() {
    if (!core.current()) throw new Error("Owner session closed");
  }

  function assignment(turn: string): Assignment {
    return { principal, bot: botId, conversation: botId, role: "primary", turn };
  }

  function events() {
    return journal.readAfter(principal, botId, 0, Number.MAX_SAFE_INTEGER);
  }

  function run(id: string) {
    const result = journal.get(principal, botId, id);
    if (!result || history.devices(id).submit !== deviceId) throw new Error("Unknown direct run");
    return result;
  }

  function selection(command: DirectMessage) {
    try {
      if (command.botId !== botId || !core.current()) return;
      const live = current.call(host, command.clientId);
      const bot = BotSchema.parse(store.get(botId));
      const approved: DirectDecision = {
        principal, deviceId, actor: "main", attended: true, origin: "paired-app", scope: "direct-text",
        role: "primary", bot, choice, command,
      };
      if (bot.id !== botId || bot.tools.length || bot.model !== tier || !isDeepStrictEqual(live, approved) ||
          host.store !== store || host.current !== current || host.script !== script || host.botId !== botId ||
          host.tier !== tier || !isDeepStrictEqual(host.choice, choice)) return;
      if (![destinations[0], destinations[1]].some(target => isDeepStrictEqual(choice, { ...target, disclose: ["text"] }))) return;
      if (![bot.name, bot.description, bot.instructions].every(safe) || core.credentialCheck()(JSON.stringify(approved))) return;
      const runCapMicros = Math.min(core.runCapMicros, Math.floor(bot.runBudgetUsd * 1_000_000));
      if (!Number.isSafeInteger(runCapMicros) || runCapMicros <= 0 || !core.current()) return;
      const scope = digest(JSON.stringify({ ...approved, command: undefined, runCapMicros }));
      const prompt = [bot.name, bot.description, bot.instructions].join("\n");
      return { scope, prompt, runCapMicros };
    } catch {
      return;
    }
  }

  function saved(id: string) {
    return db.prepare("SELECT * FROM direct_turns WHERE run = ?").get(id);
  }

  function recover() {
    const last = events().at(-1);
    if (!last || !["accepted", "claimed", "waiting"].includes(last.kind)) return;
    const { runId } = last;
    const device = history.devices(runId).submit;
    let reason: "incomplete-admission" | "interrupted" | "lost-device";
    if (!device || !saved(runId) || !models.inspect(assignment(runId))?.choice) reason = "incomplete-admission";
    else if (!core.paired(device)) reason = "lost-device";
    else if (last.kind === "claimed") reason = "interrupted";
    else return;
    if (journal.stop(principal, runId).status !== "applied") throw new Error("Direct recovery failed");
    return { runId, reason };
  }

  function matches(id: string, scope: string, command: DirectMessage) {
    const previous = saved(id);
    return previous?.scope === scope && previous.tier === tier &&
      previous.binding === digest(id, scope, JSON.stringify(command)) && history.devices(id).submit === deviceId &&
      isDeepStrictEqual(models.inspect(assignment(id))?.choice, choice);
  }

  function submit(raw: DirectMessage) {
    authorize();
    const command = plain(raw) && message.safeParse(raw).data;
    const conflict = { status: "conflict" } as const;
    if (!command || command.botId !== botId) return { status: "unsupported" } as const;
    const selected = selection(command);
    const prior = journal.lookup(principal, command);
    if (prior) {
      if (prior.status === "conflict" || prior.kind !== "accepted" || !selected ||
          !matches(prior.receipt.runId, selected.scope, command)) return conflict;
      return { status: "duplicate", receipt: prior.receipt } as const;
    }
    if (!selected) return { status: "unsupported" } as const;
    const last = events().at(-1);
    if (active || (last && !["stopped", "failed", "done"].includes(last.kind))) return conflict;
    const admission = journal.admit(principal, command);
    if (admission.status !== "accepted") return conflict;
    const { runId } = admission.receipt;
    try {
      const { scope } = selected;
      history.audit(runId, "submit", deviceId);
      db.prepare("INSERT INTO direct_turns VALUES (?, ?, ?, ?)").run(runId, scope, digest(runId, scope, JSON.stringify(command)), tier);
      const proposal = models.propose(assignment(runId), choice, core.now() + 600_000);
      if (!models.ownerDecision(proposal, "accept")) throw new Error("Direct model not approved");
      return admission;
    } catch (error) {
      journal.stop(principal, runId);
      throw error;
    }
  }

  function attemptFor(runId: string) {
    const [attemptId] = history.attempts(runId);
    return attemptId ? budget.inspect(principal, attemptId) : undefined;
  }

  function request(runId: string) {
    authorize();
    const { intent, state } = run(runId);
    const command = message.parse(intent);
    const scope = saved(runId)?.scope;
    if (command.botId !== botId || typeof scope !== "string" || !matches(runId, scope, command)) {
      throw new Error("Invalid direct binding");
    }
    if (state === "done") {
      const last = events().findLast(event => event.runId === runId);
      const attempt = attemptFor(runId);
      if (last?.kind !== "done" || history.result(runId + ".0")?.text !== last.text ||
          attempt?.status !== "settled" || attempt.runId !== runId || attempt.model !== choice.model) {
        throw new Error("Invalid direct receipt");
      }
    }
    return command;
  }

  function bot(id: string) {
    authorize();
    if (id === botId) return structuredClone(store.get(id));
  }

  function subscribe(listener: () => void) {
    authorize();
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function inspect(runId: string) {
    authorize();
    const { receipt, intent, state } = run(runId);
    const records = events().filter(event => event.runId === runId);
    const last = records.at(-1);
    const charge = last && ["done", "stopped", "failed"].includes(last.kind) ? core.charge(last) : undefined;
    return {
      receipt, intent, state, charge, events: records, attempt: attemptFor(runId),
      tier: ModelSchema.optional().parse(saved(runId)?.tier), choice: models.inspect(assignment(runId))?.choice,
    };
  }

  function context(runId: string, scope: string, text: string) {
    const facts: Extract<PublicFact, { kind: "text" }>[] = [];
    const previous = events().findLast(event => event.kind === "done");
    if (previous?.kind === "done" && saved(previous.runId)?.scope === scope) {
      const id = previous.runId;
      const original = message.parse(run(id).intent);
      const attempt = attemptFor(id);
      if (!matches(id, scope, original) || !attempt || attempt.status !== "settled" ||
          attempt.runId !== id || attempt.model !== choice.model || history.result(id + ".0")?.text !== previous.text) {
        throw new Error("Direct history unavailable");
      }
      facts.push({ kind: "text", ref: "request." + id, speaker: "owner", text: original.text });
      facts.push({ kind: "text", ref: "answer." + id, speaker: "assistant", text: previous.text });
    }
    facts.push({ kind: "text", ref: "request." + runId, speaker: "owner", text });
    return facts;
  }

  async function advance(runId: string, signal: AbortSignal, closing: Promise<void>, runtimeFor: typeof piRuntime) {
    const { state, intent } = run(runId);
    if (state !== "accepted") return state;
    const command = message.parse(intent);
    const approved = selection(command);
    if (!approved || !matches(runId, approved.scope, command) || signal.aborted ||
        journal.claim(principal, runId).status !== "applied") {
      journal.stop(principal, runId);
      return run(runId).state;
    }
    for (const listener of listeners) {
      try { listener(); } catch { listeners.delete(listener); }
    }
    const { scope, prompt, runCapMicros } = approved;
    function currentTurn() {
      return !signal.aborted && selection(command)?.scope === scope && matches(runId, scope, command) &&
        core.current() && run(runId).state === "running";
    }
    function block(reason: string, id = "review." + runId) {
      if (currentTurn()) journal.wait(principal, runId, id, reason);
    }
    const requestId = runId + ".0";
    const turn = {
      history, models, budget, assignment: assignment(runId), choice, requestId, runCapMicros,
      active: currentTurn, events, block, operation: () => undefined, credentialCheck: core.credentialCheck,
      direct: context(runId, scope, command.text), dictated: false,
    };
    const runtime = runtimeFor(async (request, signal) => {
      if (!currentTurn()) throw new Error("Direct authorization withdrawn");
      const credential = core.credentialCheck();
      const response = await script(request, signal);
      if (!plain(response)) return { kind: "refusal" };
      const result = answer.safeParse(response);
      if (!result.success || signal.aborted || credential(result.data.text)) return { kind: "refusal" };
      return result.data;
    });
    const host: TurnHost = {
      requestId, directory, signal, closing, directPrompt: prompt, wake: false, reading: false,
      destination: { provider: choice.provider, model: choice.model },
      dispatch: (destination, call) => dispatch(turn, destination, call),
      stream() {}, read: () => false,
      async write() { throw new Error("Direct tools unavailable"); },
    };
    const result = await runtime.drive(host);
    const after = run(runId).state;
    if (after !== "running") return after;
    const attempt = attemptFor(runId);
    if (!currentTurn()) {
      journal.stop(principal, runId);
    } else if (result.kind === "answer" && history.result(requestId)?.text === result.text &&
        attempt?.status === "settled" && attempt.runId === runId && attempt.model === choice.model &&
        !core.credentialCheck()(result.text)) {
      journal.settle(principal, runId, "done", result.text);
    } else {
      block("Interrupted turn");
    }
    return run(runId).state;
  }

  function drive(runId: string) {
    authorize();
    if (active?.runId === runId) return active.work;
    if (active) throw new Error("Direct chat busy");
    const { state } = run(runId);
    if (state !== "accepted") return Promise.resolve(state);
    const controller = new AbortController();
    const closing = Promise.withResolvers<void>();
    function interrupt() {
      journal.stop(principal, runId);
      return run(runId).state;
    }
    const work = Promise.resolve().then(async () => {
      const runtime = await import("./pi.ts").catch(() => undefined);
      if (controller.signal.aborted) return interrupt();
      if (!runtime) throw new Error("Direct runtime unavailable");
      return advance(runId, controller.signal, closing.promise, runtime.piRuntime).catch(interrupt);
    }).finally(() => { active = undefined; });
    active = { runId, controller, closing, work };
    return work;
  }

  async function stop(runId: string) {
    authorize();
    if (!journal.get(principal, botId, runId) || history.devices(runId).submit !== deviceId) return false;
    if (journal.stop(principal, runId).status !== "applied") return false;
    if (active?.runId === runId) {
      active.controller.abort();
      await active.work;
    }
    return true;
  }

  async function close() {
    listeners.clear();
    active?.closing.resolve();
    active?.controller.abort();
    await active?.work;
  }

  const interrupted = recover();
  const chat = Object.freeze({
    submit, inspect, drive, stop, botId, bot, request, subscribe,
    get interrupted() {
      authorize();
      return interrupted && { ...interrupted };
    },
  });
  return { chat, close };
}
