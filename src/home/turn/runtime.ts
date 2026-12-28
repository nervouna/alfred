import type { AnswerEvidence } from "../journal/records.ts";
import type { ModelRequest } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";
import type { FindCall } from "./find.ts";
import type { SelectedImage } from "./image.ts";
import type { SelectedSearch } from "./search.ts";

export interface BusyTextTarget {
  runId: string;
  position: number;
  clientId: string;
  attemptId: string;
}

export interface TextInput {
  clientId: string;
  text: string;
}

export interface TextStart extends TextInput, Destination {
  requestId: string;
  runId: string;
  position: number;
  publish(text: string, answer: AnswerEvidence): void;
}

export interface TextSession {
  readonly follow?: TextInput;
  readonly admission?: Promise<void>;
  target(): BusyTextTarget | undefined;
  enqueue(target: BusyTextTarget, input: TextInput, persist: () => void): Promise<void>;
}

export const textRuntimes = new WeakMap<Runtime, (start: TextStart) => TextSession>();

export const responsesDestination = { provider: "synthetic-responses", model: "gpt-6-luna" } as const;

export const destinations = [
  { provider: "cedar", model: "cedar-1" },
  { provider: "maple", model: "maple-2" },
  responsesDestination,
] as const;

export const maxMicros = 4096;

export interface Destination {
  provider: string;
  model: string;
}

export interface WindowReport {
  status: "ready" | "blocked";
  maxInputBytes: number;
  inputBytes: number;
  retained: string[];
  omitted: string[];
}

export interface InputWindow extends Destination {
  maxInputBytes: number;
  settledTurns: readonly string[];
  observe(report: WindowReport): void;
}

export interface Write {
  computer: string;
  path: string;
  content: string;
}

export interface Steering {
  requestId: string;
  text: string;
  input: Write;
}

export type Response =
  | FindCall
  | { kind: "ask"; input: { botId: string; brief: string } }
  | { kind: "answer"; text: string }
  | { kind: "read"; input: { file_path: string } }
  | { kind: "page"; input: { url: string; prompt: string } }
  | { kind: "write"; input: Write }
  | { kind: "refusal" };

export type ModelResponse = Response
  | { kind: "timeout" }
  | { kind: "transport"; reason: "cancelled" | "incomplete" | "failed" };

export type ModelCall = (request: ModelRequest, attemptId: string) => { blocked: "context" | "window" } | {
  boundMicros: number;
  invoke(): Promise<{ response: ModelResponse; micros: number | null }>;
};

export interface TurnHost {
  directory: string;
  requestId: string;
  destination: Destination;
  signal: AbortSignal;
  closing?: Promise<void>;
  directPrompt?: string;
  asked?: true;
  search?: SelectedSearch;
  image?: SelectedImage;
  wake: boolean;
  steering?: Steering;
  busy?: TextSession;
  reading: boolean;
  selector?: string;
  read(input: unknown, actor: "main" | "child" | "nested", callId: string): boolean;
  ask?(input: unknown, actor: "main" | "child" | "nested", callId: string): Promise<boolean>;
  page?(input: unknown, actor: "main" | "child" | "nested", callId: string): Promise<boolean>;
  find?: { kind: FindCall["kind"]; execute: NonNullable<TurnHost["page"]> };
  selectedCurrent?(): boolean;
  dispatch(destination: Destination & { vision?: boolean }, call: ModelCall): Promise<boolean>;
  stream(piece: string): void;
  write(input: unknown, actor: "main" | "child" | "nested"): Promise<OperationResult>;
}

export type RuntimeResult =
  | { kind: "parked" | "interrupted" }
  | { kind: "answer"; text: string; answer?: AnswerEvidence };

export interface Runtime {
  readonly responses?: true;
  readonly syntheticPi?: true;
  drive(host: TurnHost): Promise<RuntimeResult>;
  abort(host: TurnHost): Promise<void>;
}

export interface LocalRequest extends Destination {
  messages: readonly unknown[];
  options: unknown;
}

export type LocalScript = (request: LocalRequest, signal: AbortSignal) => Response | Promise<Response>;
