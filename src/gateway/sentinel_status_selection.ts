/** @module gateway/sentinel_status_selection */

import type { AskSystemOne } from "../core/types/system_one.ts";
import type { ToolDefinition } from "../core/types/tool.ts";
import {
  SENTINEL_COVERAGE_READ,
  SENTINEL_GOAL_STATE_READ,
} from "../sentinel/worker_goal_recovery.ts";

export const SENTINEL_ASSESSMENT_READ = "sentinel_assessment";

const statusTools = new Set([
  SENTINEL_ASSESSMENT_READ,
  SENTINEL_GOAL_STATE_READ,
  SENTINEL_COVERAGE_READ,
]);

/** Only standalone requests to report existing case status enter the selector. */
export function isSentinelStatusRequest(request: string): boolean {
  const text = request.trim().replace(/[?.!]$/, "");
  return text.length <= 240 &&
    /^(?:please\s+)?(?:show|list|report|summarize|what(?:'s| is| are)|how (?:is|are|much|many)|which|give me|do we have|assessment|coverage|goals?)\b/i
      .test(text) &&
    /\b(?:assessment|goals?|criteria|coverage|mitigations?)\b/i.test(text) &&
    !/[\n;.!?]|\b(?:and then|then|also|run|start|execute|launch|change|update|delete)\b/i
      .test(text);
}

export async function selectSentinelStatus(
  request: string,
  offered: readonly ToolDefinition[],
  ask: AskSystemOne,
  onHandoffUsage?: (usage: import("../core/types/llm.ts").LlmUsage) => void,
) {
  const candidates = offered.filter((tool) =>
    statusTools.has(tool.name) &&
    Object.values(tool.parameters).every((param) =>
      !param.required && param.default === undefined
    )
  );
  if (!candidates.length) return;
  const result = await ask({ request }, {
    status: {
      type: "choice",
      instructions:
        "Choose a single read that answers this request for existing case status with default arguments. Choose handoff for ambiguity, multiple tasks, specific IDs, or requests for action.",
      criteria: {
        ...Object.fromEntries(
          candidates.map((tool) => [tool.name, tool.description]),
        ),
        handoff: "Use the regular model for this request",
      },
    },
  }).catch(() => undefined);
  const answer = result?.answers.status;
  const usage = {
    inputTokens: result?.usage?.input_tokens ?? 0,
    outputTokens: result?.usage?.output_tokens ?? 0,
  };
  if (
    !answer || answer.type !== "choice" || !(answer.confidence >= 0.7) ||
    !candidates.some((tool) => tool.name === answer.choice)
  ) {
    if (result?.usage) onHandoffUsage?.(usage);
    return;
  }
  return {
    content: "",
    finishReason: "tool_calls",
    toolCalls: [{
      type: "function",
      id: crypto.randomUUID(),
      function: { name: answer.choice, arguments: "{}" },
    }],
    usage,
  };
}
