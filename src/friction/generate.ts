// One reading for friction, apart from the handler: the prompt that holds what collectFriction read, the model call (one
// call, no tools, no workspace, no saved session), and what Alfred's code keeps of the answer (keepRecords). A record
// stays only on the owner's own words, found in a new message of theirs, or on a fact in the log; the model's say-so
// is never enough. Nothing here puts text of a message, a quote or a record into a log line or an error: counts, ids and
// the place of a failed check only.

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Options, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

import { AGENT_SETTINGS, FRICTION_BUDGET_USD, MODELS, agentEnv, ensureProvider, managedPricingArgs } from "../agent/config.ts";
import { atProviderSearchPrice, costBases, modelSpend } from "../agent/cost.ts";
import type { ModelSpend } from "../agent/cost.ts";
import { log } from "../log.ts";
import { STATE_DIR } from "../store.ts";
import { where } from "./fields.ts";
import { AnswerSchema, FRICTION_JSON_SCHEMA, type Kept, MAX_RECORDS, frictionPrompt, frictionSystemPrompt, keepRecords as filterRecords } from "./format.ts";
import type { FrictionInputs } from "./read.ts";
import type { FrictionRecord } from "./store.ts";

export { KNOWN_DAYS, type Kept, MAX_RECORDS, frictionPrompt, frictionSystemPrompt } from "./format.ts";

/** SDK options for one reading: no tools, no settings sources, no saved session, and the cap on its spend. */
export function frictionOptions(abortController: AbortController): Options {
  return {
    model: MODELS.sonnet,
    // Not the workspace: the call has no tools and shares no project directory.
    cwd: STATE_DIR,
    env: agentEnv(),
    ...managedPricingArgs(),
    settingSources: [],
    settings: AGENT_SETTINGS,
    systemPrompt: frictionSystemPrompt(),
    tools: [],
    allowedTools: [],
    permissionMode: "dontAsk",
    // The structured answer is delivered through a tool call, which takes a second turn.
    maxTurns: 3,
    maxBudgetUsd: FRICTION_BUDGET_USD,
    outputFormat: { type: "json_schema", schema: FRICTION_JSON_SCHEMA },
    persistSession: false,
    abortController,
    // The process's stderr may repeat what it was given: only how much of it there was is logged.
    stderr: (data) => log.debug(`friction claude: ${data.length} bytes on stderr`),
  };
}

/** A reading that gave no answer: the call did not succeed, or its answer was not one. `costUsd` is what the call cost. The message holds no text of the conversation. */
export class FrictionFailed extends Error {
  readonly costUsd: number;
  readonly models?: ModelSpend;
  constructor(message: string, costUsd: number, models?: ModelSpend) {
    super(message);
    this.name = "FrictionFailed";
    this.costUsd = costUsd;
    this.models = models;
  }
}

/** What starting a reading answered: it started (with the run it made, none when there was nothing new to read), or it was refused. */
export type FrictionReply = { ok: true; body: { runId?: string } } | { ok: false; status: 409 | 503; error: string };

/**
 * What a failure says for the run's error and the log: the message of a FrictionFailed, which Alfred's code wrote without
 * text of the conversation, and for any other error only its name and its system code, since its message might hold some.
 */
export function describeFailure(err: unknown): string {
  if (err instanceof FrictionFailed) return err.message;
  if (!(err instanceof Error)) return "error";
  const code = (err as NodeJS.ErrnoException).code;
  return code === undefined ? err.name : `${err.name} ${code}`;
}

export interface Answer {
  /** The records of the answer, as the model gave them, at most MAX_RECORDS; checked by keepRecords. */
  records: unknown[];
  costUsd: number;
  models: ModelSpend;
}

export interface AskOptions {
  abortController: AbortController;
  /** The SDK's query() by default; replaced in tests. */
  runQuery?: typeof query;
}

/**
 * Asks the model. Resolves to the answer's records and what the call cost. Rejects with FrictionFailed, carrying the cost,
 * when the call ended without a success or its answer is malformed; with the SDK's error when the call is aborted or breaks.
 */
export async function askFriction(inputs: FrictionInputs, known: Pick<FrictionRecord, "id" | "what">[], { abortController, runQuery = query }: AskOptions): Promise<Answer> {
  let result: SDKResultMessage | undefined;
  await ensureProvider();
  for await (const message of runQuery({ prompt: frictionPrompt(inputs, known), options: frictionOptions(abortController) })) {
    if (message.type === "result") result = atProviderSearchPrice(message);
  }
  if (!result) throw new FrictionFailed("the call ended without a result", 0);
  log.info(`friction result cost=$${result.total_cost_usd.toFixed(6)} pricing=[${costBases(result.modelUsage)}]`);
  const costUsd = result.total_cost_usd;
  const models = modelSpend(result.modelUsage);
  // A failed call's own text may repeat the prompt: only how it ended is said.
  if (result.subtype !== "success" || result.is_error) throw new FrictionFailed(`the call failed: ${result.subtype}`, costUsd, models);
  const answer = AnswerSchema.safeParse(result.structured_output);
  if (!answer.success) throw new FrictionFailed(`the call returned a malformed answer: ${where(answer.error)}`, costUsd, models);
  if (answer.data.records.length > MAX_RECORDS) log.warn(`friction: the answer has ${answer.data.records.length} records, so only the first ${MAX_RECORDS} are read`);
  return { records: answer.data.records.slice(0, MAX_RECORDS), costUsd, models };
}

export function keepRecords(records: unknown[], inputs: FrictionInputs, known: Pick<FrictionRecord, "id">[]): Kept {
  return filterRecords(records, inputs, known, log.warn);
}
