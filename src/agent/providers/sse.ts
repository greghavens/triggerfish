/**
 * SSE (Server-Sent Events) stream parser for OpenAI-compatible streaming.
 *
 * Parses `data: ...` lines from an SSE response body into typed chunks.
 *
 * @module
 */

import type { LlmStreamChunk, LlmUsage } from "../llm.ts";
import { parseChatCompletionUsage } from "./openai_compat.ts";
import { ProviderStreamInterrupted } from "./retry.ts";
import { createLogger } from "../../core/logger/logger.ts";

const log = createLogger("llm");

/**
 * Parse an SSE response stream from an OpenAI-compatible endpoint.
 *
 * Yields LlmStreamChunk objects for each content delta.
 * The final chunk has `done: true` and includes usage if available.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  options: { readonly requireCompletion?: boolean } = {},
): AsyncIterable<LlmStreamChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
  let finishReason: string | undefined;
  let toolInputObserved = false;
  let completed = false;

  // Accumulate streaming tool call deltas keyed by index
  const toolCallAccum = new Map<
    number,
    { id?: string; name: string; arguments: string }
  >();

  try {
    while (true) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch (error) {
        if (completed) break;
        if (
          error instanceof DOMException &&
          (error.name === "AbortError" || error.name === "TimeoutError")
        ) throw error;
        throw new ProviderStreamInterrupted(error);
      }
      const { done, value } = read;
      if (done && !buffer) break;
      buffer += done
        ? decoder.decode() + "\n"
        : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      // Keep the last potentially incomplete line in the buffer
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;

        const data = trimmed.slice(5).trimStart();
        if (data === "[DONE]") {
          completed = true;
          continue;
        }

        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch (error) {
          log.debug("SSE line parse failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        if (options.requireCompletion && parsed?.error) {
          if (parsed.error === "budget_limit_reached") {
            throw new Error(
              "The Triggerfish Gateway budget ran out during this reply.",
            );
          }
          throw new ProviderStreamInterrupted(
            new Error("The gateway sent a stream error."),
          );
        }
        if (parsed) {
          const delta = parsed.choices?.[0]?.delta ??
            parsed.choices?.[0]?.message;
          // Reasoning rides a separate field so downstream code can route it
          // to a thinking UI surface without polluting the visible response
          // stream. Two spellings are in the wild for the same thing:
          // `reasoning_content` (Fireworks, DeepSeek, GLM, Kimi) and
          // `reasoning` (DeepInfra, OpenRouter). The Triggerfish Gateway
          // fails over between Fireworks and DeepInfra, so a client reading
          // only one spelling silently drops reasoning on failover.
          const reasoning = delta?.reasoning_content ?? delta?.reasoning;
          if (reasoning) {
            yield { text: "", reasoning, done: false };
          }
          if (delta?.content) {
            yield { text: delta.content, done: false };
          }
          // Accumulate tool_calls deltas (OpenAI streaming format)
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta.tool_calls) {
              if (
                !toolInputObserved &&
                (tc.id || tc.function?.name || tc.function?.arguments)
              ) {
                toolInputObserved = true;
                yield { text: "", done: false, toolInputObserved: true };
              }
              const idx = tc.index ?? 0;
              const existing = toolCallAccum.get(idx);
              if (existing) {
                existing.id ??= tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) {
                  existing.arguments += tc.function.arguments;
                }
              } else {
                toolCallAccum.set(idx, {
                  id: tc.id,
                  name: tc.function?.name ?? "",
                  arguments: tc.function?.arguments ?? "",
                });
              }
            }
          }
          if (parsed.choices?.[0]?.finish_reason) {
            finishReason = parsed.choices[0].finish_reason as string;
          }
          if (parsed.usage) {
            usage = parseChatCompletionUsage(parsed.usage);
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (options.requireCompletion && !completed) {
    throw new ProviderStreamInterrupted(
      new Error("The gateway stream ended early."),
    );
  }

  // Assemble accumulated tool calls into OpenAI format.
  // Skip entries with no function name (phantom deltas from models that
  // send empty tool_calls fragments in their stream).
  const toolCalls: unknown[] = [];
  for (
    const [_, tc] of [...toolCallAccum.entries()].sort((a, b) => a[0] - b[0])
  ) {
    if (!tc.name) continue;
    toolCalls.push({
      id: tc.id,
      type: "function",
      function: {
        name: tc.name,
        arguments: tc.arguments,
      },
    });
  }

  yield {
    text: "",
    done: true,
    usage,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(toolInputObserved && !toolCalls.length &&
      { toolInputObserved: true as const }),
    ...(finishReason ? { finishReason } : {}),
  };
}
