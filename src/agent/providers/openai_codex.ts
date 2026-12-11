/**
 * Sends model completion requests through the OpenAI Codex provider.
 *
 * @module
 */

import type OpenAI from "openai";
import type { ModelContentBlock } from "../../core/image/content.ts";
import type { LlmCompletionResult, LlmMessage } from "../../core/types/llm.ts";
import { normalizeProviderUsage, providerUsageRecord } from "./openai_compat.ts";

export function isOpenAiCodexModel(model: string): boolean {
  return /(?:^|-)codex(?:-|$)/i.test(model);
}

type Input = OpenAI.Responses.ResponseInput;
type Definition = OpenAI.Responses.FunctionTool;
type Reasoning = OpenAI.Responses.ResponseReasoningItem;

interface ToolCall {
  readonly id: string;
  readonly function: { readonly name: string; readonly arguments: string };
}

function contentForResponses(
  content: unknown,
): OpenAI.Responses.ResponseInputMessageContentList {
  if (!Array.isArray(content)) {
    return [{
      type: "input_text",
      text: typeof content === "string"
        ? content
        : JSON.stringify(content ?? ""),
    }];
  }
  return (content as ModelContentBlock[]).flatMap(
    (block): OpenAI.Responses.ResponseInputMessageContentList => {
      if (block.type === "text") {
        return [{ type: "input_text", text: block.text }];
      }
      if (block.type !== "image") return [];
      return [{
        type: "input_image",
        detail: "auto",
        image_url:
          `data:${block.source.media_type};base64,${block.source.data}`,
      }];
    },
  );
}

function isEncryptedReasoning(value: unknown): value is Reasoning {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Reasoning>;
  return item.type === "reasoning" && typeof item.id === "string" &&
    typeof item.encrypted_content === "string" && Array.isArray(item.summary);
}

function conversation(messages: readonly LlmMessage[]): Input {
  const result: Input = [];
  for (const raw of messages) {
    const message = raw as LlmMessage & {
      readonly tool_calls?: readonly ToolCall[];
      readonly tool_call_id?: string;
      readonly reasoningBlocks?: readonly unknown[];
    };
    if (message.role === "tool" && message.tool_call_id) {
      result.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content ?? ""),
      });
      continue;
    }
    if (message.role === "assistant") {
      result.push(
        ...(message.reasoningBlocks ?? []).filter(isEncryptedReasoning),
      );
      if (typeof message.content === "string" && message.content) {
        result.push({ role: "assistant", content: message.content });
      }
      for (const call of message.tool_calls ?? []) {
        result.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      continue;
    }
    if (
      message.role === "user" || message.role === "system" ||
      message.role === "developer"
    ) {
      result.push({
        role: message.role,
        content: contentForResponses(message.content),
      });
    }
  }
  return result;
}

function functionDefinitions(tools: readonly unknown[]): Definition[] {
  return tools.flatMap((tool) => {
    if (!tool || typeof tool !== "object") return [];
    const definition = tool as { type?: string; function?: Definition };
    if (
      definition.type !== "function" ||
      typeof definition.function?.name !== "string"
    ) return [];
    const { name, description, parameters } = definition.function;
    return [{
      type: "function",
      name,
      description,
      parameters: parameters ?? null,
      strict: false,
    }];
  });
}

/** Keep tool execution in Triggerfish and keep the API request stateless. */
export async function completeCodexModel(
  client: OpenAI,
  model: string,
  maxOutputTokens: number,
  messages: readonly LlmMessage[],
  tools: readonly unknown[],
  signal?: AbortSignal,
): Promise<LlmCompletionResult> {
  const response = await client.responses.create({
    model,
    input: conversation(messages),
    tools: functionDefinitions(tools),
    max_output_tokens: maxOutputTokens,
    store: false,
    include: ["reasoning.encrypted_content"],
  }, { signal });
  if (response.status === "failed" || response.status === "cancelled") {
    throw new Error("The Codex model request failed.");
  }
  const toolCalls = response.output.flatMap((item) =>
    response.status === "completed" && item.type === "function_call"
      ? [{
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments },
      }]
      : []
  );
  const reasoningBlocks = response.output.filter(isEncryptedReasoning);
  const content = response.output.flatMap((item) =>
    item.type === "message"
      ? item.content.map((part) =>
        part.type === "output_text" ? part.text : part.refusal
      )
      : []
  ).join("");
  const inputDetails = providerUsageRecord(response.usage?.input_tokens_details);
  const outputDetails = providerUsageRecord(response.usage?.output_tokens_details);
  return {
    content,
    toolCalls,
    usage: normalizeProviderUsage({
      input: response.usage?.input_tokens,
      output: response.usage?.output_tokens,
      cacheRead: inputDetails?.cached_tokens,
      cacheWrite: inputDetails?.cache_write_tokens,
      reasoning: outputDetails?.reasoning_tokens,
    }),
    finishReason: toolCalls.length
      ? "tool_calls"
      : response.status === "incomplete"
      ? response.incomplete_details?.reason === "max_output_tokens" ? "length" : "other"
      : "stop",
    ...(!toolCalls.length && response.output.some((item) => item.type === "function_call") && { toolInputObserved: true as const }),
    ...(reasoningBlocks.length && { reasoningBlocks }),
  };
}
