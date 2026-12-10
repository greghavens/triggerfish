/**
 * Shared OpenAI-compatible chat completions protocol helpers.
 *
 * Used by provider adapters that speak the OpenAI chat completions wire
 * format. Imports are type-only to keep this module free of runtime
 * dependencies and import cycles.
 *
 * @module
 */

import type { LlmCompletionResult } from "../llm.ts";
import type { ModelContentBlock } from "../../core/image/content.ts";

/**
 * Convert content blocks to OpenAI-compatible multimodal format.
 *
 * Strings pass through unchanged, non-array values are JSON-stringified,
 * text and image blocks are mapped to OpenAI parts, and any other block is
 * returned as-is.
 *
 * @param content - Message content (string or content block array)
 * @returns OpenAI-compatible content
 */
export function convertOpenAiContent(
  content: string | unknown,
): string | unknown[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return (content as ModelContentBlock[]).map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image") {
      return {
        type: "image_url",
        image_url: {
          url: `data:${block.source.media_type};base64,${block.source.data}`,
        },
      };
    }
    return block;
  });
}

/**
 * Parse a non-streaming OpenAI-compatible chat completion response body.
 *
 * Reads the first choice's message content, tool calls, and reasoning
 * (`reasoning_content` preferred over `reasoning`), plus token usage and
 * finish reason.
 *
 * @param data - Parsed JSON response body
 * @returns The completion result
 */
export function parseChatCompletionResponse(
  data: Record<string, unknown>,
): LlmCompletionResult {
  const choices = data.choices as Record<string, unknown>[] | undefined;
  const message = choices?.[0]?.message as Record<string, unknown> | undefined;
  const usage = data.usage as Record<string, unknown> | undefined;
  const finishReason = choices?.[0]?.finish_reason as string | undefined;
  return {
    content: (message?.content as string) ?? "",
    toolCalls: (message?.tool_calls as unknown[]) ?? [],
    ...(message?.reasoning_content ?? message?.reasoning
      ? {
        reasoning: (message?.reasoning_content ?? message?.reasoning) as string,
      }
      : {}),
    usage: {
      inputTokens: (usage?.prompt_tokens as number) ?? 0,
      outputTokens: (usage?.completion_tokens as number) ?? 0,
    },
    ...(finishReason ? { finishReason } : {}),
  };
}

/**
 * Build JSON request headers with bearer-token authorization.
 *
 * Key order is fixed: `Content-Type` first, then `Authorization`.
 *
 * @param apiKey - Provider API key sent as the bearer token
 * @returns The request headers
 */
export function buildBearerJsonHeaders(
  apiKey: string,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`,
  };
}
