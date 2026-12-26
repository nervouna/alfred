import { setTimeout } from "node:timers/promises";

export const first = { type: "input", requestId: "message-1", content: "Say hello" } as const;
export const pending = { type: "input", requestId: "message-2", content: "Save a note" } as const;
export const agent = { model: { provider: "faux", modelId: "faux-1" } };
export const thinking = "Thinking longer";
export const unfinished = "Incomplete";

export async function until<T>(description: string, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(5);
  }
  throw new Error("Timed out waiting for " + description);
}
