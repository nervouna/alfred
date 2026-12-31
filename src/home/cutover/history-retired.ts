import { z } from "zod";

import { BotIdSchema, TaskSchema } from "../../api/schema.ts";

const timestamp = z.iso.datetime();
const envelope = { id: z.int().positive(), at: timestamp };
const reference = { id: TaskSchema.shape.id, botId: BotIdSchema.optional() };
const condition = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("changes") }),
  z.strictObject({
    kind: z.enum(["equals", "contains"]),
    value: z.string().min(1).refine(value => [...value].length <= 200),
  }),
]);

const update = z.strictObject({
  ...reference,
  title: z.string().refine(value => value.trim().length > 0 && [...value].length <= 80),
  url: z.string().max(2048).refine(value => URL.canParse(value) && new URL(value).protocol === "https:"),
  pointer: z.string().max(256).refine(value => (!value || value.startsWith("/")) && !/~(?![01])/.test(value)),
  condition,
  intervalMinutes: z.int().min(5).max(10_080),
  taskId: TaskSchema.shape.id.optional(),
  status: z.enum(["active", "paused"]),
  pausedBy: z.enum(["owner", "failures"]).optional(),
  failures: z.int().min(0).max(5),
  lastValue: z.string().max(500).optional(),
  lastCheckedAt: timestamp.optional(),
  lastHitAt: timestamp.optional(),
  lastError: z.string().max(300).optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).refine(row => (row.status === "paused") === (row.pausedBy !== undefined));

export const retiredEvent = z.discriminatedUnion("type", [
  z.strictObject({ ...envelope, type: z.literal("watcher.updated"), data: update }),
  z.strictObject({ ...envelope, type: z.literal("watcher.removed"), data: z.strictObject(reference) }),
]);
