import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { DEFAULT_BOT_ID, MessageSendSchema, QuestionAnswerSchema, type QuestionAsked } from "../../api/schema.ts";
import type { ApiOptions } from "../../api/server.ts";
import { InvalidAnswer } from "../../channels.ts";
import { type MessageSend, normalize } from "../journal/records.ts";
import {
  current, type Open, parse, type QuestionHost, type QuestionRequest, type QuestionView, refused, reply, route, safe, type Target,
} from "./records.ts";
import { QuestionStore } from "./store.ts";

export type { QuestionAuthority, QuestionHost, QuestionRequest, QuestionView } from "./records.ts";

export class HomeQuestions {
  readonly #store: QuestionStore;
  readonly #host: QuestionHost;
  readonly #device: string;
  readonly #aborting = new Set<string>();
  readonly api: Required<Pick<ApiOptions, "handler" | "admit" | "events" | "received">>;

  constructor(db: DatabaseSync, host: QuestionHost) {
    this.#device = host.deviceId;
    this.#host = host;
    const store = new QuestionStore(db, this.#device);
    this.#store = store;
    this.api = {
      handler: {
        authorizeApp: id => this.#paired(id),
        async submit() { throw new Error("Durable admission required"); },
        stopRun: async id => this.#stop(id),
        answerQuestion: async (id, answers) => this.#tap(id, answers),
      },
      admit: message => this.#admit(message),
      received: client => this.#paired() && !!store.received(client),
      events: {
        lastId: () => this.#paired() ? store.lastId() : 0,
        readSince: (after, limit) => this.#paired() ? store.readSince(after, limit) : [],
        subscribe: listener => store.subscribe(event => { if (this.#paired()) listener(event); }),
      },
    };
  }

  #paired(id = this.#device) {
    try {
      return id === this.#device && this.#host.deviceId === id && this.#host.authorizeApp(id) === true;
    } catch {
      return false;
    }
  }

  #allowed(target: Target) {
    return current(this.#host, target) && this.#paired(target.deviceId);
  }

  ask(request: QuestionRequest, signal?: AbortSignal): QuestionView {
    const parsed = parse(request);
    if (!parsed || signal?.aborted) return refused;
    const { target, questions } = parsed;
    return this.#store.change<QuestionView>(() => {
      const prior = this.#store.get(target.id);
      if (prior) return this.#inspect(prior, target, questions);
      if (!this.#allowed(target) || signal?.aborted) return refused;
      const previous = this.#store.pending();
      if (previous) this.#cancel(previous.question);
      const question = { id: randomUUID(), runId: target.assignment.turn, questions };
      this.#store.append({ type: "question.asked", data: question }, { target });
      return { status: "pending", question };
    }, view => {
      if (signal && view.status === "pending") this.#watch(view.question.id, signal);
    });
  }

  #watch(id: string, signal: AbortSignal) {
    const cancel = () => {
      if (!this.#store.isOpen) return;
      this.#store.change(() => {
        const open = this.#store.pending();
        if (open?.question.id === id) this.#cancel(open.question);
      });
      this.#aborting.delete(id);
    };
    const abort = addAbortListener(signal, () => {
      detach();
      this.#aborting.add(id);
      if (this.#store.busy) queueMicrotask(cancel);
      else cancel();
    });
    const detach = this.#store.subscribe(event => {
      if (event.type === "question.answered" && event.data.id === id) {
        abort[Symbol.dispose]();
        detach();
      }
    });
  }

  inspect(request: QuestionRequest): QuestionView {
    const parsed = parse(request);
    if (!parsed) return refused;
    const { target, questions } = parsed;
    return this.#store.change(() => {
      const prior = this.#store.get(target.id);
      return prior ? this.#inspect(prior, target, questions) : refused;
    });
  }

  #inspect(prior: Open, target: Target, questions: QuestionAsked["questions"]): QuestionView {
    if (!isDeepStrictEqual(prior.target, target) || !isDeepStrictEqual(prior.question.questions, questions)) return refused;
    const view = this.#store.view(prior);
    if (view.status === "pending") return this.#active(prior) ? view : refused;
    return this.#allowed(target) ? view : refused;
  }

  cancel(request: QuestionRequest) {
    const parsed = parse(request);
    if (!parsed) return false;
    return this.#store.change(() => {
      const open = this.#store.pending();
      if (!open || !isDeepStrictEqual(parsed.target, open.target) ||
          !isDeepStrictEqual(parsed.questions, open.question.questions)) return false;
      this.#cancel(open.question);
      return true;
    });
  }

  #cancel({ id, runId }: QuestionAsked) {
    this.#store.append({ type: "question.answered", data: { id, runId, answers: {}, cancelled: true } });
  }

  #active(open: Open) {
    if (this.#allowed(open.target) && !this.#aborting.has(open.question.id)) return true;
    this.#cancel(open.question);
    return false;
  }

  #stop(runId: string) {
    return this.#store.change(() => {
      const open = this.#store.pending();
      if (!open || open.question.runId !== runId || !this.#active(open)) return false;
      this.#cancel(open.question);
      return true;
    });
  }

  #tap(id: string, answers: Record<string, string>) {
    return this.#store.change(() => {
      const open = this.#store.pending();
      if (!open || open.question.id !== id || !this.#active(open)) return false;
      const command = QuestionAnswerSchema.safeParse({ type: "question.answer", questionId: id, answers }).data;
      const result = command && reply(open.question, command);
      if (!result) throw new InvalidAnswer("Invalid answers for this question");
      this.#store.append({ type: "question.answered", data: { id, runId: open.question.runId, answers: result.answers } }, { command });
      return true;
    });
  }

  #admit(value: MessageSend) {
    const message = MessageSendSchema.safeParse(value).data;
    if (!message || (message.botId && message.botId !== DEFAULT_BOT_ID) ||
        !safe(message.text) || !safe(message.clientId) || message.files?.some(file => !safe(file.path))) return "unsupported";
    return this.#store.change(() => {
      if (!this.#paired() || this.#store.rejected(message.clientId)) return "conflict";
      const prior = this.#store.received(message.clientId);
      if (prior) return isDeepStrictEqual(prior, normalize(message)) ? "duplicate" : "conflict";
      const open = this.#store.pending();
      if (!open || !this.#active(open)) return this.#store.reject(message.clientId);
      const { id, runId } = open.question;
      const kind = route(message, runId);
      if (kind === "other") {
        const response = this.#host.other?.(structuredClone(message));
        if (!response || !safe(response)) return "unsupported";
        if (!this.#active(open)) return this.#store.reject(message.clientId);
        this.#store.inbound(message);
        this.#store.outbound(response);
      } else if (kind === "stop") {
        this.#store.inbound(message);
        this.#cancel(open.question);
        this.#store.outbound("已停止当前运行。");
      } else {
        const result = reply(open.question, message);
        if (!result) return "unsupported";
        this.#store.inbound(message, runId);
        this.#store.append({ type: "question.answered", data: { id, runId, answers: result.answers } }, { command: message });
      }
      return "accepted";
    });
  }
}
