import { addAbortListener } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";

import type { Assignment, Choice } from "../models/index.ts";
import { plain } from "../operations/policy.ts";
import type { AttachmentMessage } from "./attachment.ts";
import { SelectedRead } from "./read.ts";
import { citedAnswer, pageReference, question, safe, title } from "./search.ts";

const approval = z.strictObject({
  clientId: z.string().min(1).refine(safe),
  text: z.string().max(457),
  url: z.string().max(200).refine(pageReference),
  prompt: question,
  title,
  provider: z.string(),
  model: z.string(),
  disclose: z.tuple([z.literal("text"), z.literal("tool")]).readonly(),
  maxBytes: z.int().positive().max(4096),
  expiresAt: z.int().positive(),
}).refine(({ text, prompt, url }) => text === prompt + "\n" + url);

export interface PageHost {
  approved: z.infer<typeof approval>;
  current(): unknown;
  transport(url: string, signal: AbortSignal): Promise<unknown>;
  review(answer: string): boolean;
}

export function capturePage(host: PageHost): PageHost {
  const transport = host.transport;
  const fixture = typeof transport === "function" && !Object.is(transport, globalThis.fetch);
  return {
    approved: structuredClone(host.approved),
    current: () => fixture ? host.current() : undefined,
    transport(url, signal) {
      if (!fixture || Object.is(transport, globalThis.fetch)) throw new Error("Page fixture required");
      return transport.call(host, url, signal);
    },
    review: text => host.review(text),
  };
}

export function pageChoice({ provider, model, disclose }: PageHost["approved"]) {
  return { provider, model, disclose };
}

interface PageContext {
  host: PageHost;
  assignment: Assignment;
  intent: AttachmentMessage;
  deviceId: string;
  choice: Choice;
  signal: AbortSignal;
  now(): number;
  active(): boolean;
  credential(value: string): boolean;
}

function decode(response: unknown, { url, title, maxBytes }: PageHost["approved"]) {
  if (!plain(response)) return;
  const { body, ...metadata } = response;
  const expected = { url, status: 200, redirected: false, contentType: "text/plain" };
  if (!isDeepStrictEqual(metadata, expected) || !types.isUint8Array(body) || !body.byteLength || body.byteLength > maxBytes) return;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  if (!text.trim() || !safe(text) || /[\t\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800]/u.test(text)) return;
  return JSON.stringify({ title, url, text });
}

export class SelectedPage extends SelectedRead {
  readonly kind = "page";
  readonly text: string;
  readonly #load: () => Promise<string | undefined>;

  constructor(db: DatabaseSync, context: PageContext) {
    const { host, assignment, intent, choice, signal, deviceId } = context;
    const grant = approval.parse(host.approved);
    const { turn: runId, ...scope } = assignment;
    const { clientId, text, prompt, url, title, expiresAt } = grant;
    const approved = { ...grant, ...scope, runId, deviceId, actor: "main", attended: true };
    if (intent.clientId !== clientId || intent.text !== text || intent.files || !isDeepStrictEqual(choice, pageChoice(grant)) ||
        !isDeepStrictEqual(scope, { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary" }) ||
        context.credential(JSON.stringify(grant))) throw new Error("Page unavailable");
    super(db, {
      kind: "page", runId, deviceId, binding: JSON.stringify(approved), identity: url, reference: url, input: { url, prompt },
      authorized() {
        const now = context.now();
        return Number.isSafeInteger(now) && now >= 0 && now < expiresAt &&
          isDeepStrictEqual(host.current(), approved) && !signal.aborted && context.active();
      },
      credential: context.credential,
      review: answer => citedAnswer(answer, title, url) && host.review(answer) === true,
    });
    this.text = text;
    this.#load = async () => {
      signal.throwIfAborted();
      const cancelled = Promise.withResolvers<undefined>();
      const listener = addAbortListener(signal, () => cancelled.resolve(undefined));
      try {
        const response = await Promise.race([host.transport(url, signal), cancelled.promise]);
        signal.throwIfAborted();
        if (this.authorized()) return decode(response, grant);
      } finally {
        listener[Symbol.dispose]();
      }
    };
  }

  async execute(input: unknown, ref: string) {
    try {
      const request = this.claim(input, ref);
      return !request || this.commit(request, await this.#load());
    } catch {
      return false;
    }
  }
}
