import { looksLikeSecret } from "../../agent/memory.ts";
import type { Command } from "../../api/schema.ts";
import type { ApiOptions } from "../../api/server.ts";
import { InvalidAnswer } from "../../channels.ts";
import { log } from "../../log.ts";
import type { JournalEvent } from "../journal/index.ts";
import { ChoiceSchema, type Choice } from "../models/history.ts";
import type { PairedAskHost } from "../turn/asked.ts";
import { TurnHome, type BusyTextTarget, type HomeOptions, type SteeringTarget } from "../turn/index.ts";
import { destinations } from "../turn/runtime.ts";
import { Deliveries } from "./events.ts";
import { runnerChannel } from "./runner.ts";

interface Profiles {
  direct?: true;
  pairedAsk?: PairedAskHost;
  askHistory?: true;
}

type Gateway = ReturnType<typeof gateway>["api"];
type TextGateway = Omit<Gateway, "admit"> & { admit: NonNullable<ApiOptions["admit"]> };

export function homeGateway(home: TurnHome, approved: Choice, targets: undefined, options: { busyText: "current" }): TextGateway;
export function homeGateway(
  home: TurnHome, approved: Choice, targets: ReadonlyMap<string, BusyTextTarget>, options: { busyText: true },
): TextGateway;
export function homeGateway(home: TurnHome, approved: Choice, targets?: ReadonlyMap<string, SteeringTarget>, options?: Profiles): Gateway;
export function homeGateway(
  home: TurnHome, approved: Choice, targets?: ReadonlyMap<string, SteeringTarget>, options?: Profiles & { busyText?: true | "current" },
) {
  const busy = options?.busyText;
  if (options && busy !== undefined) {
    const valid = busy === "current" ? targets === undefined : busy === true && !!targets;
    if (!valid || options.direct || options.pairedAsk || options.askHistory) throw new Error("Incompatible busy text gateway");
  }
  const { api } = gateway(home, approved, targets, false, options?.direct, options?.pairedAsk, options?.askHistory, busy);
  if (!busy) return api;
  return {
    ...api,
    admit(command: Extract<Command, { type: "message.send" }>) {
      if (busy === "current") return home.admitCurrentText(command) ?? api.admit(command);
      if (!targets?.has(command.clientId)) return api.admit(command);
      const target = targets.get(command.clientId);
      if (!target || !("attemptId" in target)) return "conflict" as const;
      return home.submitBusy(command, structuredClone(target) as BusyTextTarget);
    },
  };
}

export async function openRunnerGateway(options: HomeOptions, approved: Choice, targets?: ReadonlyMap<string, SteeringTarget>) {
  const computer = { ...options.computer };
  const home = new TurnHome({ ...options, computer });
  try {
    const { api, returned } = gateway(home, approved, targets, true);
    const channel = runnerChannel(computer, returned);
    function close() {
      channel.close();
      return home.close();
    }
    return { ...api, home, computers: channel.computers, close };
  } catch (error) {
    await home.close();
    throw error;
  }
}

function runnerWait(facts: JournalEvent[]) {
  const last = facts.at(-1);
  const offset = last?.kind === "steered" ? -2 : -1;
  const wait = facts.at(offset);
  if (wait?.kind !== "progress" || wait.key !== "runner") return;
  if (last?.kind === "steered" && (last.runId !== wait.runId || last.after !== wait.id)) return;
  const resumed = facts.at(offset - 1);
  if (resumed?.kind !== "resumed" || resumed.runId !== wait.runId || resumed.decisionId !== "write." + wait.runId) return;
  return wait;
}

function gateway(
  home: TurnHome, approved: Choice, targets: ReadonlyMap<string, SteeringTarget> | undefined, automatic: boolean, paired = false,
  pairedAsk?: PairedAskHost, askHistory = false, busy?: true | "current",
) {
  const choice = ChoiceSchema.parse(approved);
  if (!destinations.some((item) => item.provider === choice.provider && item.model === choice.model)) {
    throw new Error("Unsupported destination");
  }
  if (askHistory && (askHistory !== true || paired || !pairedAsk)) throw new Error("Incompatible ask history");
  home.bindBusyText(busy ? choice : undefined, () => events.refresh(), busy === "current");
  const answerAsk = home.bindPairedAsk(pairedAsk, () => events.refresh(), id => handler.stopRun(id), askHistory ? choice : undefined);
  const facts = home.events(0);
  const latest = facts.at(-1);
  const active = latest && !["done", "failed", "stopped"].includes(latest.kind) ? latest : undefined;
  if (active) home.bindDestination(active.runId, choice);
  let work: ReturnType<TurnHome["drive"]> | undefined;
  let stopping: string | undefined;
  let stoppingDirect: string | undefined;
  let signal: { position: number; live: () => boolean } | undefined;
  const direct = paired ? home.direct : undefined;
  const events = new Deliveries(home, id => id === stopping || id === stoppingDirect, paired, askHistory);

  function driveDirect(runId: string) {
    if (!direct) throw new Error("Direct chat unavailable");
    void direct.drive(runId).finally(() => events.refresh()).catch(() => log.error("Direct turn delivery unavailable"));
  }

  function returned(live?: () => boolean) {
    signal = undefined;
    if (!live || stopping) return;
    const wait = runnerWait(home.events(0));
    if (!wait) return;
    signal = { position: wait.id, live };
    void Promise.resolve().then(recheck).catch(() => log.error("Home computer return unavailable"));
  }

  function recheck() {
    if (!signal || work) return;
    const { position, live } = signal;
    signal = undefined;
    if (stopping || !live()) return;
    const wait = runnerWait(home.events(0));
    if (wait?.id !== position) return;
    const { state, operation, devices } = home.inspect(wait.runId);
    if (state !== "running" || operation?.outcome !== "approved" || devices.answer !== devices.submit) return;
    home.bindDestination(wait.runId, choice);
    if (live()) resume();
  }

  function drive(runId: string) {
    const current = home.drive(runId);
    work = current;
    const failed = () => log.error("Home turn delivery unavailable");
    void Promise.resolve().then(() => events.refresh()).catch(failed);
    void current.finally(() => {
      if (work === current) work = undefined;
      events.refresh();
      recheck();
    }).catch(failed);
  }

  function resume() {
    if (work || stopping) return false;
    const last = home.events(0).at(-1);
    if (!last) return false;
    const ready = home.resumeWrite(last.runId);
    events.refresh();
    if (ready) drive(last.runId);
    return ready;
  }

  function received(clientId: string) {
    return home.events(0).some(fact => fact.clientId === clientId);
  }

  function admit(command: Extract<Command, { type: "message.send" }>) {
    const { clientId, text, files } = command;
    if ((files && !home.attachmentsEnabled) || (command.input === "voice" && !home.dictationEnabled) ||
        text.trimStart().startsWith("/") ||
        !text.isWellFormed() || text.includes("\0") || looksLikeSecret(text) || looksLikeSecret(clientId) || /\bBearer\s+\S+/i.test(text) ||
        home.containsCredential(clientId + "\n" + text)) return "unsupported";
    const { botId, input = "text" } = command;
    if (botId) {
      if (!direct || input !== "text" || files || targets?.has(clientId) || pairedAsk?.clientId === clientId) return "unsupported";
      const result = direct.submit({ ...command, input, botId });
      if (result.status === "accepted") driveDirect(result.receipt.runId);
      events.refresh();
      return result.status;
    }
    if (stopping && !received(clientId)) return "conflict";
    const result = home.submit(command, choice, targets);
    if (result.status === "conflict" || result.status === "unsupported") return result.status;
    const last = home.events(0).at(-1);
    if (!work && !stopping && last?.kind === "accepted" && last.runId === result.receipt.runId) {
      home.bindDestination(last.runId, choice);
      drive(last.runId);
    }
    events.refresh();
    return result.status;
  }

  const handler: ApiOptions["handler"] = {
    authorizeApp: (id) => home.authorizeApp(id),
    async submit() { throw new Error("Durable admission required"); },
    async stopRun(runId) {
      if (direct && home.pairedEvents(0).some(fact => fact.conversationId === direct.botId && fact.runId === runId)) {
        if (stoppingDirect) return false;
        stoppingDirect = runId;
        try {
          return await direct.stop(runId);
        } finally {
          stoppingDirect = undefined;
          events.refresh();
        }
      }
      if (stopping) return false;
      stopping = runId;
      try {
        return await home.stop(runId);
      } finally {
        stopping = undefined;
        events.refresh();
      }
    },
    async answerQuestion(id, answers) {
      const open = events.question(id);
      if (!open) return false;
      const { card, decisionId, runId } = open;
      if (Object.keys(answers).length !== 1 || !Object.hasOwn(answers, card.question) ||
          !card.options.some((option) => option.label === answers[card.question])) {
        throw new InvalidAnswer("Select one option on the current card");
      }
      if (decisionId === "ask." + id) {
        if (stopping) return false;
        return answerAsk(id, answers);
      }
      if (work) await work;
      if (!home.answer(runId, decisionId, { via: "tap", answers })) return false;
      const decided = home.decision(runId, card);
      if (decided === "confirm") resume();
      else drive(runId);
      return decided === "confirm" || decided === "decline";
    },
  };

  if (active) {
    const { operation } = home.inspect(active.runId);
    const decided = active.kind === "waiting" && active.decisionId === operation?.operationId && operation.outcome !== "waiting";
    if (operation?.outcome === "approved") {
      if (!automatic || !runnerWait(facts)) resume();
    } else if (active.kind !== "waiting" || decided) drive(active.runId);
  }
  if (direct) {
    const last = home.pairedEvents(0).findLast(fact => fact.conversationId === direct.botId);
    if (last?.kind === "accepted") driveDirect(last.runId);
  }
  const api = {
    handler, events, admit, resume, received: home.attachmentsEnabled ? received : undefined,
    ...(direct && { bots: { get: direct.bot } }),
  };
  return { api, returned };
}
