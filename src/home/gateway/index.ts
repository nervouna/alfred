import { looksLikeSecret } from "../../agent/memory.ts";
import type { Command } from "../../api/schema.ts";
import type { ApiOptions } from "../../api/server.ts";
import { InvalidAnswer } from "../../channels.ts";
import { log } from "../../log.ts";
import { ChoiceSchema, type Choice } from "../models/history.ts";
import type { SteeringTarget, TurnHome } from "../turn/index.ts";
import { destinations } from "../turn/runtime.ts";
import { Deliveries } from "./events.ts";

export function homeGateway(home: TurnHome, approved: Choice, targets?: ReadonlyMap<string, SteeringTarget>) {
  const choice = ChoiceSchema.parse(approved);
  if (!destinations.some((item) => item.provider === choice.provider && item.model === choice.model)) {
    throw new Error("Unsupported destination");
  }
  const latest = home.events(0).at(-1);
  const active = latest && !["done", "failed", "stopped"].includes(latest.kind) ? latest : undefined;
  if (active) home.bindDestination(active.runId, choice);
  let work: ReturnType<TurnHome["drive"]> | undefined;
  let stopping = false;
  const events = new Deliveries(home, () => stopping);

  function drive(runId: string) {
    const current = home.drive(runId);
    work = current;
    const failed = () => log.error("Home turn delivery unavailable");
    void Promise.resolve().then(() => events.refresh()).catch(failed);
    void current.finally(() => {
      if (work === current) work = undefined;
      events.refresh();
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
    if ((files && !home.attachmentsEnabled) || command.botId || command.input === "voice" || text.trimStart().startsWith("/") ||
        !text.isWellFormed() || text.includes("\0") || looksLikeSecret(text) || looksLikeSecret(clientId) || /\bBearer\s+\S+/i.test(text) ||
        home.containsCredential(clientId + "\n" + text)) return "unsupported";
    if (stopping && !received(clientId)) return "conflict";
    const result = home.submit({ clientId, text, files }, choice, targets);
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
      if (stopping) return false;
      stopping = true;
      try {
        return await home.stop(runId);
      } finally {
        stopping = false;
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
    if (operation?.outcome === "approved") resume();
    else if (active.kind !== "waiting" || decided) drive(active.runId);
  }
  return { handler, events, admit, resume, received: home.attachmentsEnabled ? received : undefined };
}
