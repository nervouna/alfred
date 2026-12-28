import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { wrappedAnswer } from "../../agent/ask-format.ts";
import { ASK_TIMEOUT_MS } from "../../agent/config.ts";
import type { QuestionOutcome } from "../../agent/questions.ts";
import type { QuestionAsked } from "../../api/schema.ts";
import { decision, plain } from "../operations/policy.ts";
import { type AskHost, type AskRequest, digest, parseRequest, prepare, type Prepared } from "./policy.ts";
import { AskStore, type Row } from "./store.ts";

export type { AskAuthority, AskHost, AskRequest } from "./policy.ts";

export interface AskView {
  status: Row["status"];
  question?: QuestionAsked;
  result?: string;
}

export interface AskClaim {
  status: "claimed";
  claimId: string;
  tappedAt: number;
  assignment: Readonly<Pick<AskRequest, "botId" | "brief">>;
}

export type AskExecution = Pick<AskClaim, "tappedAt" | "assignment">;

export type AskOutcome =
  | { status: "answered"; answer: string }
  | { status: "unused" | "rejected" | "uncertain" };

const refused = Object.freeze({ status: "refused" } as const);

function view(row: Row): AskView {
  if (row.status !== "done") return { status: row.status };
  const result: unknown = JSON.parse(row.result!);
  if (typeof result !== "string") throw new Error();
  return { status: "done", result };
}

export class HomeAsks {
  readonly #store: AskStore;
  readonly #host: AskHost;

  constructor(db: DatabaseSync, host: AskHost) {
    this.#store = new AskStore(db);
    this.#host = host;
  }

  propose(request: AskRequest): AskView {
    return this.#visit(request, true, (row, { question }) => {
      if (row.status === "queued" && this.#store.show(row)) return { status: "waiting", question };
      if (row.status === "waiting") return { status: "waiting", question };
      return view(row);
    });
  }

  answer(request: AskRequest, questionId: string, outcome: QuestionOutcome): AskView {
    return this.#visit(request, false, (row, { card }, now) => {
      if (questionId !== row.questionId) return refused;
      if (row.status !== "waiting") return view(row);
      if (plain(outcome) && "cancelled" in outcome && outcome.cancelled === true) return this.#store.close(row, "cancelled");
      const tap = decision(card, outcome);
      if (tap === "decline") return this.#store.close(row, "declined");
      if (tap !== "confirm") return this.#store.close(row, "refused");
      this.#store.approve(row, now);
      return { status: "approved" };
    });
  }

  claim(request: AskRequest): AskView | AskClaim {
    return this.#visit(request, false, (row, prepared) => {
      if (row.status !== "approved") return view(row);
      const claimId = randomUUID();
      if (!this.#store.claim(row, claimId)) return view(row);
      const { botId, brief } = prepared.request;
      return { status: "claimed", claimId, tappedAt: row.tapped!, assignment: Object.freeze({ botId, brief }) };
    });
  }

  async consume(request: AskRequest, execute: (execution: AskExecution) => Promise<AskOutcome>): Promise<AskView> {
    const parsed = parseRequest(request);
    if (!parsed) return refused;
    const claim = this.claim(parsed);
    if (claim.status !== "claimed") return claim;
    const { assignment, tappedAt, claimId } = claim;
    let outcome: AskOutcome;
    try {
      outcome = await execute({ assignment, tappedAt });
    } catch {
      return { status: "uncertain" };
    }
    if (outcome.status === "answered") return this.complete(parsed, claimId, outcome.answer);
    if (outcome.status !== "unused" && outcome.status !== "rejected") return { status: "uncertain" };
    const retired = this.#store.transaction(() => {
      const row = this.#store.get(parsed.id);
      if (row?.status !== "uncertain" || row.request !== JSON.stringify(parsed)) return false;
      return this.#store.reject(row, claimId);
    });
    return retired ? refused : { status: "uncertain" };
  }

  complete(request: AskRequest, claimId: string, answer: string): AskView {
    return this.#visit(request, false, (row, prepared, now) => {
      if (typeof claimId !== "string" || digest(claimId) !== row.claim) return refused;
      if (row.status !== "uncertain") return view(row);
      if (row.tapped === null || now - row.tapped >= ASK_TIMEOUT_MS) return view(row);
      if (typeof answer !== "string" || !answer.isWellFormed()) return view(row);
      const { botId, id } = prepared.request;
      const result = wrappedAnswer({ kind: "done", botName: prepared.botName, botId, runId: id, answer });
      this.#store.complete(row, result);
      return { status: "done", result };
    });
  }

  #visit<T extends AskView | AskClaim>(
    input: AskRequest,
    create: boolean,
    apply: (row: Row, prepared: Prepared, now: number) => T,
  ): T | typeof refused {
    const request = parseRequest(input);
    if (!request) return refused;
    return this.#store.transaction(() => {
      const now = this.#host.now();
      if (!Number.isSafeInteger(now) || now < 0) return refused;
      this.#store.expire(now);
      const row = this.#store.get(request.id);
      if (!row && !create) return refused;
      if (row && (row.request !== JSON.stringify(request) || row.runId !== request.runId)) return refused;
      const prepared = prepare(this.#host, request, row?.questionId ?? randomUUID());
      if (!prepared || (row && (row.identity !== prepared.identity || row.question !== JSON.stringify(prepared.question)))) {
        if (row && ["queued", "waiting", "approved"].includes(row.status)) this.#store.close(row, "refused");
        return refused;
      }
      const record = row ?? this.#store.reserve(prepared);
      if (!record || (record.tapped !== null && record.tapped > now)) return refused;
      return apply(record, prepared, now);
    }) ?? refused;
  }
}
