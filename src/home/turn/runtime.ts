import type { ModelRequest } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";

export const destinations = [
  { provider: "cedar", model: "cedar-1" },
  { provider: "maple", model: "maple-2" },
] as const;

export const maxMicros = 4096;

export interface Destination {
  provider: string;
  model: string;
}

export interface Write {
  computer: string;
  path: string;
  content: string;
}

export type Response =
  | { kind: "answer"; text: string }
  | { kind: "write"; input: Write }
  | { kind: "refusal" };

export type ModelCall = (request: ModelRequest) => {
  boundMicros: number;
  invoke(): Promise<{ response: Response; micros: number | null }>;
};

export interface TurnHost {
  directory: string;
  requestId: string;
  destination: Destination;
  signal: AbortSignal;
  wake: boolean;
  dispatch(destination: Destination, call: ModelCall): Promise<boolean>;
  stream(piece: string): void;
  write(input: unknown, actor: "main" | "child" | "nested"): Promise<OperationResult>;
}

export type RuntimeResult =
  | { kind: "parked" | "interrupted" }
  | { kind: "answer"; text: string };

export interface Runtime {
  drive(host: TurnHost): Promise<RuntimeResult>;
  abort(host: TurnHost): Promise<void>;
}

export interface LocalRequest extends Destination {
  messages: readonly unknown[];
  options: unknown;
}

export type LocalScript = (request: LocalRequest, signal: AbortSignal) => Response | Promise<Response>;
