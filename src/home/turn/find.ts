import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { checkToolInput } from "../../agent/guard.ts";
import type { Assignment, Choice } from "../models/index.ts";
import type { AttachmentMessage } from "./attachment.ts";
import { digest, identity, notePath, readFile, SelectedRead } from "./read.ts";
import { safe } from "./search.ts";

function visible(text: string) {
  return safe(text) && !/[\t\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800]/u.test(text);
}

const phrase = z.string().min(1).max(128).refine(text => text.trim() === text && !/[\n/\\]/.test(text) && visible(text));
const pattern = phrase.regex(/^[a-z0-9*][a-z0-9*-]*(?:\.md)?$/).refine(value => {
  if (!value.includes("*")) return notePath.safeParse("notes/" + value).success;
  return value.indexOf("*") === value.lastIndexOf("*");
});
export const findCall = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("glob"), input: z.strictObject({ path: z.literal("notes"), pattern }),
  }),
  z.strictObject({
    kind: z.literal("grep"),
    input: z.strictObject({ path: z.literal("notes"), pattern: phrase, output_mode: z.literal("files_with_matches") }),
  }),
]);

export type FindCall = z.infer<typeof findCall>;

const approval = z.strictObject({
  clientId: z.string().min(1).max(128).refine(visible),
  text: z.string().min(1).max(256).refine(text => !/[\n/\\]/.test(text) && visible(text)),
  provider: z.string(),
  model: z.string(),
  disclose: z.tuple([z.literal("text"), z.literal("tool")]).readonly(),
  notBefore: z.int().nonnegative(),
  expiresAt: z.int().positive(),
  call: findCall,
  files: z.array(notePath.refine(visible)).min(1).max(8).readonly(),
}).refine(({ files, text, call, notBefore, expiresAt }) =>
  new Set(files).size === files.length && text.includes(call.input.pattern) && notBefore < expiresAt);

export interface FindHost {
  approved: z.infer<typeof approval>;
  current(): unknown;
  review(text: string): boolean;
}

function permitted(workspace: string, { call, files }: FindHost["approved"]) {
  const name = call.kind === "glob" ? "Glob" : "Grep";
  return !checkToolInput(workspace, name, call.input) &&
    files.every(file_path => !checkToolInput(workspace, "Read", { file_path }));
}

function snapshot(workspace: string, files: readonly string[]) {
  const stamps = files.map(file_path => JSON.stringify(identity({ workspace, file_path })));
  return { stamps, key: digest(...stamps) };
}

export function admitFind(host: FindHost, workspace: string, message: AttachmentMessage, now: number) {
  try {
    const grant = approval.parse(host.approved);
    if (message.clientId !== grant.clientId || message.text !== grant.text || !Number.isSafeInteger(now) ||
        now < grant.notBefore || now >= grant.expiresAt || !permitted(workspace, grant)) return;
    return snapshot(workspace, grant.files).key;
  } catch {
    return;
  }
}

function matches(name: string, pattern: string) {
  const star = pattern.indexOf("*");
  if (star === -1) return name === pattern;
  return name.length >= pattern.length - 1 && name.startsWith(pattern.slice(0, star)) && name.endsWith(pattern.slice(star + 1));
}

interface FindContext {
  host: FindHost;
  assignment: Assignment;
  intent: AttachmentMessage;
  workspace: string;
  deviceId: string;
  choice: Choice;
  signal: AbortSignal;
  identity: string;
  now(): number;
  active(): boolean;
  credential(value: string): boolean;
  allowed(file: string): boolean;
}

export class SelectedFind extends SelectedRead {
  readonly text: string;
  readonly kind: FindCall["kind"];
  readonly #load: () => string | undefined;

  constructor(db: DatabaseSync, context: FindContext) {
    const { host, assignment, intent, workspace, choice, deviceId, signal } = context;
    const grant = approval.parse(host.approved);
    const { turn: runId, ...scope } = assignment;
    const { clientId, text, files, call, provider, model, disclose, notBefore, expiresAt } = grant;
    const approved = { ...grant, ...scope, runId, workspace, deviceId, actor: "main", attended: true };
    if (intent.clientId !== clientId || intent.text !== text || intent.files ||
        !isDeepStrictEqual(choice, { provider, model, disclose }) ||
        !isDeepStrictEqual(scope, { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary" }) ||
        context.credential(JSON.stringify(grant))) throw new Error("Selection unavailable");
    super(db, {
      kind: call.kind, runId, deviceId, binding: digest(JSON.stringify(approved)), identity: context.identity,
      reference: text, input: call.input,
      authorized() {
        const now = context.now();
        return Number.isSafeInteger(now) && now >= notBefore && now < expiresAt &&
          isDeepStrictEqual(host.current(), approved) && !signal.aborted && context.active();
      },
      credential: context.credential,
      review: answer => host.review(answer),
    });
    this.text = text;
    this.kind = call.kind;
    if (!this.result() && snapshot(workspace, files).key !== this.identity) throw new Error("Selection changed");
    this.#load = () => {
      if (!permitted(workspace, grant) || !files.every(context.allowed)) return;
      const before = snapshot(workspace, files);
      if (before.key !== this.identity || !this.authorized()) return;
      const hits: string[] = [];
      for (const [index, file_path] of files.entries()) {
        if (call.kind === "glob") {
          if (matches(basename(file_path), call.input.pattern)) hits.push(file_path);
          continue;
        }
        const body = readFile({ workspace, file_path }, before.stamps[index]!, () => this.authorized());
        if (!visible(body) || context.credential(body)) return;
        if (body.includes(call.input.pattern)) hits.push(file_path);
      }
      if (snapshot(workspace, files).key !== this.identity) return;
      return JSON.stringify(hits.sort());
    };
  }

  execute(input: unknown, ref: string) {
    return this.read(input, ref, this.#load);
  }

  override reviewed(text: string) {
    const fact = this.result();
    return fact?.kind === "tool" && fact.outcome.state === "success" && fact.outcome.text === text &&
      super.reviewed(text) && isDeepStrictEqual(this.result(), fact);
  }
}
