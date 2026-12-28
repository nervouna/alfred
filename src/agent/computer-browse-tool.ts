import { tool } from "@anthropic-ai/claude-agent-sdk";

import { browseOperation } from "../computers/browse.ts";
import type { ComputerCalls } from "../computers/calls.ts";

export {
  BROWSE_FIRST_LINE, BROWSE_LAUNCHER, BROWSE_LIMITS, BROWSE_MARGIN_MS, ELEMENT_LINES_BYTES,
  browseRequest, browseResultSchema, browseShape, browseText,
} from "../computers/browse.ts";
export type { BrowseInput, BrowseResult } from "../computers/browse.ts";

export function computerBrowseToolDefinition(calls: Pick<ComputerCalls, "grantFor" | "runJob">) {
  const browse = browseOperation(calls);
  return tool(browse.name, browse.description, browse.inputSchema, browse.handler);
}
