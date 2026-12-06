/**
 * Inline tool definitions for agent meta-operations.
 *
 * Subagent spawning and agent listing are defined inline because
 * they are wired directly in the gateway executor.
 *
 * @module
 */

import type { ToolDefinition } from "../../../core/types/tool.ts";
import { codingCliAgents } from "../../../core/coding_cli_selection.ts";

function buildSubagentDef(): ToolDefinition {
  return {
    name: "subagent",
    description:
      "Spawn a sub-agent ONLY for tasks requiring independent tool access (file operations, API calls, web searches). NEVER use for calculations, summarization, formatting, or any task you can do with the data you already have. If you have the data, process it yourself. Set agent to claude or codex when the owner explicitly requests that model. When the owner explicitly requests an installed coding CLI for code analysis, use claude-code, codex-cli or opencode and supply the relevant context.",
    parameters: {
      agent: {
        type: "string",
        required: false,
        enum: ["claude", "codex", ...codingCliAgents],
        description:
          "Owner-selected model family or installed coding CLI. Use claude or codex for Triggerfish's configured model providers. Use claude-code, codex-cli or opencode for an analysis assignment with the CLI's own account and settings. Supply relevant code in context. The parent applies changes through its workspace tools.",
      },
      backend: {
        type: "string",
        required: false,
        description:
          "Optional provider ID from Codex or OpenCode configuration. With OpenCode, also supply a model. Omit to use the CLI's configured backend.",
      },
      model: {
        type: "string",
        required: false,
        description:
          "Optional coding CLI model override. For OpenCode use provider/model or provide backend separately. Omit to use the CLI's configured model.",
      },
      reasoning: {
        type: "string",
        required: false,
        description:
          "Optional coding CLI reasoning or effort override. In OpenCode this is the selected model's variant, so also supply its model. Omit to use configured settings.",
      },
      task_name: {
        type: "string",
        required: false,
        description:
          "Short stable name for this assignment, such as review_browser_policy.",
      },
      context: {
        type: "string",
        required: false,
        description:
          "Relevant context from the parent turn, including constraints and files the subagent should know about.",
      },
      task: {
        type: "string",
        description: "What the sub-agent should accomplish",
        required: true,
      },
      tools: {
        type: "string",
        description:
          "Comma-separated subset of the delegated Triggerfish profile’s tools. Omit for an installed coding CLI.",
        required: false,
      },
    },
  };
}

function buildAgentsListDef(): ToolDefinition {
  return {
    name: "agents_list",
    description: "List configured LLM providers/agents.",
    parameters: {},
  };
}

/** Agent meta-tools: subagent, agents_list. */
export function buildAgentInlineDefinitions(): readonly ToolDefinition[] {
  return [buildSubagentDef(), buildAgentsListDef()];
}

/** @deprecated Use buildAgentInlineDefinitions instead */
export const getAgentInlineDefinitions = buildAgentInlineDefinitions;
