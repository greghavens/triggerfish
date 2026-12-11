/**
 * Shared OpenAI-compatible chat completions protocol helpers.
 *
 * Used by provider adapters that speak the OpenAI chat completions wire
 * format. Imports are type-only to keep this module free of runtime
 * dependencies and import cycles.
 *
 * @module
 */

import type { LlmCompletionResult, LlmUsage } from "../llm.ts";
import type { ModelContentBlock } from "../../core/image/content.ts";

/** Narrow provider JSON without coercing absent or malformed usage fields. */
export function providerUsageRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function providerTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Preserve the provider's totals and distinguish reported zero from unavailable details. */
export function normalizeProviderUsage(fields: {
  readonly input: unknown;
  readonly output: unknown;
  readonly cacheRead: unknown;
  readonly cacheWrite: unknown;
  readonly reasoning: unknown;
  readonly inputExcludesCache?: boolean;
}): LlmUsage {
  const uncached = providerTokenCount(fields.input) ?? 0;
  const cachedInputTokens = providerTokenCount(fields.cacheRead);
  const cacheWriteInputTokens = providerTokenCount(fields.cacheWrite);
  const reasoningTokens = providerTokenCount(fields.reasoning);
  const input = fields.inputExcludesCache
    ? uncached + (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0)
    : uncached;
  return {
    inputTokens: Number.isFinite(input) ? input : uncached,
    outputTokens: providerTokenCount(fields.output) ?? 0,
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(cacheWriteInputTokens !== undefined && { cacheWriteInputTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
  };
}

/** Parse Chat Completions usage. Cache and reasoning details are already in the totals. */
export function parseChatCompletionUsage(value: unknown): LlmUsage {
  const usage = providerUsageRecord(value);
  const prompt = providerUsageRecord(usage?.prompt_tokens_details);
  const completion = providerUsageRecord(usage?.completion_tokens_details);
  return normalizeProviderUsage({
    input: usage?.prompt_tokens,
    output: usage?.completion_tokens,
    cacheRead: providerTokenCount(prompt?.cached_tokens) ?? usage?.prompt_cache_hit_tokens,
    cacheWrite: prompt?.cache_write_tokens,
    reasoning: completion?.reasoning_tokens,
  });
}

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
  const finishReason = choices?.[0]?.finish_reason as string | undefined;
  return {
    content: (message?.content as string) ?? "",
    toolCalls: (message?.tool_calls as unknown[]) ?? [],
    ...(message?.reasoning_content ?? message?.reasoning
      ? {
        reasoning: (message?.reasoning_content ?? message?.reasoning) as string,
      }
      : {}),
    usage: parseChatCompletionUsage(data.usage),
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
