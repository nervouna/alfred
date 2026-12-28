import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { ProviderResult } from "../providers/index.ts";
import type { SelectedImage } from "./image.ts";
import { maxMicros, responsesDestination } from "./runtime.ts";

const maxWireBytes = 90 * 1024;
const outputLimit = 1024;
const inputLimit = maxMicros - outputLimit;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const part = z.union([
  z.strictObject({ type: z.literal("output_text"), text: z.string().min(1).max(1024), annotations: z.tuple([]) }),
  z.strictObject({ type: z.literal("refusal"), refusal: z.string().min(1).max(1024) }),
]);
const item = z.strictObject({
  type: z.literal("message"), id, role: z.literal("assistant"), phase: z.literal("final_answer"),
  status: z.literal("completed"), content: z.tuple([part]),
});
const terminal = z.strictObject({
  type: z.literal("response.completed"), sequence_number: z.literal(2),
  response: z.strictObject({
    id, model: z.literal(responsesDestination.model), status: z.literal("completed"),
    metadata: z.strictObject({ operation: z.uuid() }), output: z.tuple([item]),
    usage: z.strictObject({ input_tokens: z.int().positive(), output_tokens: z.int().positive(), total_tokens: z.int().positive() }),
  }),
});

function record(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function count(value: unknown) {
  return typeof value === "number" && value > 0 ? Math.ceil(value) : 0;
}

export class ImageAttempt {
  readonly #image: SelectedImage;
  readonly #operation: string;
  readonly #data: string;
  readonly #events: unknown[] = [];
  #observed = 0;

  constructor(image: SelectedImage, operation: string) {
    this.#image = image;
    this.#operation = operation;
    this.#data = image.take();
  }

  get data() {
    return this.#data;
  }

  #payload() {
    return {
      model: responsesDestination.model, store: false, stream: true, max_output_tokens: outputLimit,
      metadata: { operation: this.#operation },
      input: [{ role: "user", content: [
        { type: "input_text", text: this.#image.text },
        { type: "input_image", detail: "auto", image_url: "data:image/png;base64," + this.#data },
      ] }],
    };
  }

  fits() {
    return Buffer.byteLength(JSON.stringify(this.#payload())) <= maxWireBytes && Buffer.byteLength(this.#image.text) <= inputLimit;
  }

  payload(raw: unknown) {
    const body = record(raw);
    const expected = this.#payload();
    if (body.model !== expected.model || !isDeepStrictEqual(body.input, expected.input) ||
        !this.#image.authorized() || !this.fits()) throw new Error("Unexpected image request");
    return expected;
  }

  check(body: unknown) {
    if (!isDeepStrictEqual(body, this.#payload()) || !this.#image.authorized()) throw new Error("Image unavailable");
  }

  received(response: Response) {
    if (response.redirected || response.url || response.status !== 200 || !this.#image.authorized()) {
      throw new Error("Image response unavailable");
    }
  }

  observe(event: unknown) {
    if (this.#events.length < 4) this.#events.push(event);
    const usage = record(record(record(event).response).usage);
    const sum = count(usage.input_tokens) + count(usage.output_tokens);
    this.#observed = Math.max(this.#observed, sum, count(usage.total_tokens));
  }

  charge({ outcome, usage }: ProviderResult) {
    if (this.#observed > maxMicros) return Math.min(this.#observed, Number.MAX_SAFE_INTEGER);
    if (this.#events.length !== 3 || !usage?.consistent || usage.costUsd === null) return null;
    const last = terminal.safeParse(this.#events[2]).data;
    if (!last) return null;
    const { id, model, metadata, output: [message], usage: bill } = last.response;
    const created = { id, model, metadata, status: "in_progress", output: [] };
    if (metadata.operation !== this.#operation || id === message.id ||
        !isDeepStrictEqual(this.#events[0], { type: "response.created", response: created, sequence_number: 0 }) ||
        !isDeepStrictEqual(this.#events[1], { type: "response.output_item.done", item: message, output_index: 0, sequence_number: 1 }) ||
        bill.input_tokens > inputLimit || bill.output_tokens > outputLimit || bill.input_tokens !== usage.inputTokens ||
        bill.output_tokens !== usage.outputTokens || bill.total_tokens !== usage.totalTokens) return null;
    const [content] = message.content;
    if (content.type === "refusal") return outcome.kind === "refusal" ? bill.total_tokens : null;
    return outcome.kind === "answer" && content.text === outcome.text ? bill.total_tokens : null;
  }
}
