import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  AgentDoc, AssistantEntry, GenerationTask, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID as rootId, ToolTask, UserEntry,
  type Conversation, type EntryId, type Harness, type SignalKey, type Tx,
} from "@earendil-works/pi-durable";

import type { Steering, TurnHost } from "./runtime.ts";

async function ownerInput(tx: Tx, requestId: string, text: string) {
  const input = await tx.submissionByRequest(rootId, requestId);
  if (input?.type !== "input" || input.conversationId !== rootId || input.requestId !== requestId ||
      (input.status !== "placed" && input.status !== "done")) throw new Error("Missing Pi input");
  const entry = await tx.entry(UserEntry, input.entry);
  const message = entry?.model?.[0];
  if (entry?.conversationId !== rootId || entry.model?.length !== 1 || message?.role !== "user" ||
      message.content !== text) throw new Error("Mismatched Pi input");
  return input;
}

async function sleepingWrite(tx: Tx, steering: Steering, signal: SignalKey<boolean>) {
  const live = await tx.doc(LiveDoc, rootId);
  const { run, tools } = live;
  const slot = tools?.[0];
  if (!run || run.turns !== 1 || run.afterRun || run.yield || live.generation || live.nestedTools?.length ||
      tools?.length !== 1 || slot?.status !== "sleeping" || !slot.taskId || slot.unoffered ||
      slot.name !== "computer_write" || slot.callId !== "scratch-write") throw new Error("Pi is not waiting for a write");
  const generation = await tx.task(run.taskId);
  const task = await tx.task(slot.taskId);
  const assistant = await tx.latestEntryId(rootId);
  if (!assistant || generation?.kind !== GenerationTask.definition.name || generation.conversationId !== rootId ||
      generation.abortRequested || generation.state.status !== "waiting" ||
      !isDeepStrictEqual(generation.state.on, [slot.taskId]) ||
      !isDeepStrictEqual(generation.state.checkpoint, { phase: "tools", assistant, tools: [slot.taskId], pending: [] })) {
    throw new Error("Mismatched Pi generation");
  }
  if (task?.kind !== ToolTask.definition.name || task.owner !== run.taskId || task.conversationId !== rootId ||
      task.abortRequested || task.state.status !== "sleeping" || !isDeepStrictEqual(task.state.signals, [signal]) ||
      !isDeepStrictEqual(task.input, { kind: "model", assistant, callId: slot.callId }) ||
      !isDeepStrictEqual(task.state.checkpoint, { phase: "parked", arguments: steering.input, replay: "safe" })) {
    throw new Error("Mismatched Pi task");
  }
  const entry = await tx.entry(AssistantEntry, assistant);
  const answer = entry?.model?.[0];
  if (entry?.byTaskId !== run.taskId || answer?.role !== "assistant" || answer.stopReason !== "toolUse") {
    throw new Error("Missing Pi tool request");
  }
  const calls = answer.content.filter(part => part.type === "toolCall");
  const call = calls[0];
  if (calls.length !== 1 || call?.name !== slot.name || call.id !== slot.callId ||
      !isDeepStrictEqual(call.arguments, steering.input)) throw new Error("Mismatched Pi write");
  return run;
}

export async function steer(
  harness: Harness, root: Conversation, host: TurnHost, steering: Steering, signal: SignalKey<boolean>,
) {
  const { scheduling, tasks, submissions } = await harness.inspect(context);
  if (!host.wake || scheduling !== "paused") throw new Error("Pi checkpoint unavailable");
  const { requestId, text } = steering;
  const original = await root.commit(async tx => {
    const first = await ownerInput(tx, host.requestId, host.requestId);
    if (first.status === "done") {
      if (tasks.length || submissions.length) throw new Error("Pi still running");
      return first;
    }
    const agent = await tx.doc(AgentDoc, root.id);
    const run = await sleepingWrite(tx, steering, signal);
    if (run.inputs.length !== 1 || run.inputs[0] !== first.id || run.first !== first.entry ||
        agent.model?.provider !== host.destination.provider || agent.model.modelId !== host.destination.model ||
        agent.maxTurns !== 2) throw new Error("Pi assignment changed");
    const prior = await tx.submissionByRequest(root.id, requestId);
    if (tasks.length !== 2 || !tasks.some(item => item.state.kind === "waiting" && item.record.id === run.taskId) ||
        !tasks.some(item => item.state.kind === "sleeping" && item.record.owner === run.taskId) ||
        submissions.length !== (prior ? 2 : 1) || submissions[0]?.id !== first.id || submissions[1]?.id !== prior?.id) {
      throw new Error("Unexpected Pi work");
    }
    if (!prior) {
      const inbox = await tx.doc(InboxDoc, root.id);
      if (inbox.items.length || host.signal.aborted) throw new Error("Pi input unavailable");
      await root.admit(tx, { type: "input", requestId, content: text, whenBusy: "steer", whenIdle: "reject" });
    }
    return first;
  }, context);
  if (original.status === "placed") {
    await root.commit(async tx => {
      const second = await tx.submissionByRequest(root.id, requestId);
      const { items } = await tx.doc(InboxDoc, root.id);
      const queued = items[0];
      if (second?.type !== "input" || second.status !== "queued" || items.length !== 1 ||
          queued?.id !== second.id || queued.mode !== "steer" || queued.content !== text || queued.entry || queued.onAbort) {
        throw new Error("Mismatched Pi steer");
      }
    }, context);
  }
  const submission = await harness.submission(original.id, context);
  if (!submission) throw new Error("Pi input disappeared");
  return submission;
}

export async function verifySteering(harness: Harness, host: TurnHost, steering: Steering, answer?: EntryId) {
  await harness.commit(async tx => {
    const first = await ownerInput(tx, host.requestId, host.requestId);
    const second = await ownerInput(tx, steering.requestId, steering.text);
    if (first.id === second.id || first.entry === second.entry) throw new Error("Duplicate Pi input");
    if (answer !== undefined) {
      if (first.status !== "done" || second.status !== "done" || first.answer !== answer || second.answer !== answer) {
        throw new Error("Mismatched Pi answer");
      }
      return;
    }
    const { run } = await tx.doc(LiveDoc, rootId);
    if (first.status !== "placed" || second.status !== "placed" || run?.first !== first.entry ||
        run.inputs.length !== 2 || run.inputs[0] !== first.id || run.inputs[1] !== second.id) {
      throw new Error("Pi steer did not join the original run");
    }
  }, context);
}
