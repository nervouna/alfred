import { isDeepStrictEqual } from "node:util";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  AgentDoc, AssistantEntry, GenerationTask, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID as rootId, UserEntry,
  type Conversation, type EntryId, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";

import type { ModelRequest } from "../models/index.ts";
import type { BusyTextTarget, TextInput, TextSession, TextStart } from "./runtime.ts";

interface Position {
  submissionId: SubmissionId;
  taskId: TaskId;
  attempt: number;
}

interface Input extends TextInput {
  requestId: string;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Busy text evidence unavailable");
}

async function inputRecord(tx: Tx, input: Input) {
  const record = await tx.submissionByRequest(rootId, input.requestId);
  check(record?.type === "input" && record.conversationId === rootId && record.requestId === input.requestId &&
    (record.status === "placed" || record.status === "done"));
  const entry = await tx.entry(UserEntry, record.entry);
  const user = entry?.model?.[0];
  check(entry?.conversationId === rootId && entry.model?.length === 1 && user?.role === "user" && user.content === input.text);
  return record;
}

async function generation(tx: Tx, start: TextStart, input: Input): Promise<Position> {
  const placed = await inputRecord(tx, input);
  const agent = await tx.doc(AgentDoc, rootId);
  const live = await tx.doc(LiveDoc, rootId);
  const { run, generation } = live;
  check(placed.status === "placed" && run?.inputs.length === 1 && run.inputs[0] === placed.id && run.first === placed.entry);
  check(!run.afterRun && !run.yield && run.turns === 0 && generation?.attempt === 1 && !generation.retry &&
    !generation.deferred && !live.tools?.length && !live.nestedTools?.length && !live.compactions?.length);
  check(agent.maxTurns === 1 && agent.model?.provider === start.provider && agent.model.modelId === start.model);
  const task = await tx.task(run.taskId);
  check(task?.kind === GenerationTask.definition.name && !task.abortRequested && task.conversationId === rootId &&
    task.state.status === "running" && !task.restarts);
  const checkpoint = task.state.checkpoint;
  check(checkpoint && typeof checkpoint === "object" && !Array.isArray(checkpoint) && checkpoint.phase === "request" &&
    checkpoint.attempt === generation.attempt && checkpoint.cutoff === await tx.latestEntryId(rootId) &&
    isDeepStrictEqual(checkpoint.model, agent.model));
  return { submissionId: placed.id, taskId: run.taskId, attempt: generation.attempt };
}

async function completed(tx: Tx, input: Input, position: Position, attemptId: string) {
  const record = await inputRecord(tx, input);
  check(record.status === "done" && record.id === position.submissionId);
  const entry = await tx.entry(AssistantEntry, record.answer);
  const message = entry?.model?.[0];
  check(entry?.conversationId === rootId && entry.byTaskId === position.taskId && entry.model?.length === 1 &&
    message?.role === "assistant" && message.stopReason === "stop");
  const blocks = message.content.filter(part => part.type !== "thinking");
  const block = blocks[0];
  check(blocks.length === 1 && block?.type === "text" && block.text.trim() && block.text.isWellFormed() && !block.text.includes("\0"));
  return { text: block.text, answer: { client: input.clientId, attemptId }, answerId: record.answer };
}

export class BusyText implements TextSession {
  readonly start: TextStart;
  #root?: Conversation;
  #initial?: Position;
  #current?: Position;
  #attempt?: string;
  #accepting = false;
  #pending?: Promise<void>;
  #first?: Awaited<ReturnType<typeof completed>>;
  #follow?: Input & { id: SubmissionId };

  constructor(start: TextStart) {
    this.start = start;
  }

  get follow() {
    return this.#follow;
  }

  get admission() {
    return this.#pending;
  }

  target() {
    if (!this.#accepting || this.#pending || !this.#initial || this.#follow || !this.#attempt) return;
    const { runId, position, clientId } = this.start;
    return { runId, position, clientId, attemptId: this.#attempt };
  }

  async prepare(root: Conversation, transcript: TranscriptContext) {
    const input = this.#follow ?? this.start;
    const messages = transcript.messages.filter(message => message.role !== "system");
    const first = messages[0];
    check(first?.role === "user" && first.content === this.start.text && !getCurrentTools(transcript.messages).length);
    const { position, reply } = await root.commit(async tx => {
      const position = await generation(tx, this.start, input);
      check(!(await tx.doc(InboxDoc, rootId)).items.length);
      if (!this.#follow) {
        check(!this.#initial && messages.length === 1);
        return { position };
      }
      check(this.#initial && this.#attempt && !this.#first && this.#follow.id === position.submissionId &&
        this.#initial.taskId !== position.taskId);
      const reply = await completed(tx, this.start, this.#initial, this.#attempt);
      return { position, reply };
    }, context);
    if (reply) {
      const assistant = messages[1];
      const last = messages[2];
      check(messages.length === 3 && assistant?.role === "assistant" && assistant.stopReason === "stop" &&
        last?.role === "user" && last.content === input.text);
      const parts = assistant.content.filter(part => part.type !== "thinking");
      check(parts.length === 1 && parts[0]?.type === "text" && parts[0].text === reply.text);
      this.start.publish(reply.text, reply.answer);
      this.#first = reply;
    } else {
      this.#initial = position;
      this.#root = root;
    }
    this.#current = position;
  }

  verify(request: ModelRequest, attemptId: string) {
    const { runId, text, provider, model } = this.start;
    const required = [{ kind: "text", ref: "request." + runId, speaker: "owner", text }];
    if (this.#follow) {
      check(this.#first);
      required.push({ kind: "text", ref: "first." + runId, speaker: "assistant", text: this.#first.text });
      required.push({ kind: "text", ref: "follow." + runId, speaker: "owner", text: this.#follow.text });
    }
    check(request.provider === provider && request.model === model && isDeepStrictEqual(request.facts.slice(-required.length), required));
    this.#attempt = attemptId;
  }

  async during<T>(call: () => Promise<T>) {
    this.#accepting = !this.#follow;
    try {
      return await call();
    } finally {
      this.#accepting = false;
      await this.#pending;
    }
  }

  async enqueue(target: BusyTextTarget, input: TextInput, persist: () => void) {
    const root = this.#root;
    const initial = this.#initial;
    const attemptId = this.#attempt;
    check(root && initial && attemptId && isDeepStrictEqual(this.target(), target));
    const requestId = "follow." + target.runId + "." + target.position;
    const draft = { ...input, requestId };
    const admission = root.commit(async tx => {
      check(isDeepStrictEqual(initial, await generation(tx, this.start, this.start)));
      check(!(await tx.doc(InboxDoc, rootId)).items.length && !await tx.submissionByRequest(rootId, requestId));
      return root.admit(tx, { type: "input", requestId, content: draft.text, whenBusy: "followUp", whenIdle: "reject" });
    }, context);
    this.#pending = admission.then(async id => {
      await root.commit(async tx => {
        check(isDeepStrictEqual(initial, await generation(tx, this.start, this.start)));
        const queued = await tx.submissionByRequest(rootId, requestId);
        const { items } = await tx.doc(InboxDoc, rootId);
        const item = items[0];
        check(queued?.type === "input" && queued.id === id && queued.status === "queued" && items.length === 1 &&
          item?.id === id && item.mode === "followUp" && item.content === draft.text && !item.entry && !item.onAbort);
      }, context);
      persist();
      this.#follow = { ...draft, id };
    });
    await this.#pending;
  }

  async finish(tx: Tx, answer: EntryId) {
    check(this.#attempt && this.#current && this.#initial);
    if (this.#follow) {
      check(this.#first);
      const original = await completed(tx, this.start, this.#initial, this.#first.answer.attemptId);
      check(isDeepStrictEqual(original, this.#first) && original.answerId !== answer);
    }
    const result = await completed(tx, this.#follow ?? this.start, this.#current, this.#attempt);
    check(result.answerId === answer);
    return { text: result.text, answer: result.answer };
  }
}
