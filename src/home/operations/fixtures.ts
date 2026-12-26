import type { OperationRun, WriteReceipt, WriteRequest } from "./index.ts";

export const call = {
  name: "computer_write",
  input: { computer: "scratch-1", path: "notes/message.txt", content: "[你好](https://example.org)\npath：elsewhere" },
};

export const run = {
  principal: "owner",
  conversationId: "chat-1",
  runId: "run-1",
  botId: "alfred",
  actor: "main",
  authenticatedOwner: true,
  active: true,
  attended: true,
  tools: ["Read", "computer_write"],
  pdfDocuments: false,
  computer: {
    botId: "alfred",
    computerId: "scratch-1",
    grantRevision: 7,
    profile: "operate",
    registered: true,
    unlocked: true,
    scratch: true,
  },
} satisfies OperationRun;

export function written(request: WriteRequest): WriteReceipt {
  const { operationId, intentId, computerId, content } = request;
  return { operationId, intentId, computerId, outcome: "written", bytes: Buffer.byteLength(content) };
}
