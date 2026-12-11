/**
 * Creates language model transports for OpenCode providers.
 *
 * @module
 */

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
  SharedV3ProviderMetadata,
} from "@ai-sdk/provider";
import {
  AI,
  ai,
  type FinishReason,
  type LanguageModel,
  type Message,
  type ToolCall,
  ToolResultPart,
  type Usage,
} from "@opencode/ai";
import type { TransportSettings } from "./gateway_packages.ts";
import { providerTokenCount, providerUsageRecord } from "./openai_compat.ts";

type ModelFactory = (id: string, settings: TransportSettings) => LanguageModel;

const finishReasons: Partial<
  Record<FinishReason, LanguageModelV3FinishReason["unified"]>
> = {
  stop: "stop",
  length: "length",
  "tool-calls": "tool-calls",
  "content-filter": "content-filter",
  error: "error",
};

function toMetadata(usage?: Usage): SharedV3ProviderMetadata | undefined {
  if (typeof usage?.cost === "number") {
    return { opencode: { reportedCostUsd: usage.cost } };
  }
}

/** Preserve numeric wire evidence separately from SDK totals and metadata. */
function usageAttestation(usage: Usage | undefined, provider: string) {
  const metadata = usage?.providerMetadata;
  const raw = providerUsageRecord(metadata?.[provider] ?? metadata?.openai ?? metadata?.anthropic);
  if (!raw) return;
  const counts = (source: Record<string, unknown> | undefined, keys: readonly string[]) =>
    Object.fromEntries(keys.flatMap((key) => {
      const count = providerTokenCount(source?.[key]);
      // Preserve presence of malformed counters for the attestation. A
      // malformed cache-write field is not an omission.
      if (count === undefined && (!source || !Object.hasOwn(source, key))) return [];
      return [[key, count ?? null]];
    }));
  return {
    ...counts(raw, [
      "input_tokens", "output_tokens", "cache_read_input_tokens",
      "cache_creation_input_tokens", "prompt_tokens", "completion_tokens",
    ]),
    input_tokens_details: counts(providerUsageRecord(raw.input_tokens_details), [
      "cached_tokens", "cache_write_tokens",
    ]),
    prompt_tokens_details: counts(providerUsageRecord(raw.prompt_tokens_details), [
      "cached_tokens", "cache_write_tokens",
    ]),
    ...(raw.iterations !== undefined && raw.iterations !== null &&
      (!Array.isArray(raw.iterations) || raw.iterations.length > 0) &&
      { billingIterations: true }),
  };
}

function toUsage(usage: Usage | undefined, provider: string): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: usage?.inputTokens,
      noCache: usage?.nonCachedInputTokens,
      cacheRead: usage?.cacheReadInputTokens,
      cacheWrite: usage?.cacheWriteInputTokens,
    },
    outputTokens: {
      total: usage?.outputTokens,
      text: usage?.outputTokens === undefined
        ? undefined
        : Math.max(0, usage.outputTokens - (usage.reasoningTokens ?? 0)),
      reasoning: usage?.reasoningTokens,
    },
    raw: usageAttestation(usage, provider),
  };
}

function toolCall(
  part: Pick<
    ToolCall,
    "id" | "name" | "input" | "providerExecuted" | "providerMetadata"
  >,
) {
  return {
    type: "tool-call" as const,
    toolCallId: part.id,
    toolName: part.name,
    input: JSON.stringify(part.input ?? {}),
    providerExecuted: part.providerExecuted,
    providerMetadata: part
      .providerMetadata as LanguageModelV3Content["providerMetadata"],
  };
}

function toMessages(
  prompt: LanguageModelV3CallOptions["prompt"],
): Message.Input[] {
  return prompt.map((message) => {
    switch (message.role) {
      case "system":
        return { role: "system", content: message.content };
      case "user":
        return {
          role: "user",
          content: message.content.map((part) =>
            part.type === "text"
              ? {
                type: "text",
                text: part.text,
                providerMetadata: part.providerOptions,
              }
              : {
                type: "media",
                media: part.data,
                mediaType: part.mediaType,
                filename: part.filename,
                providerMetadata: part.providerOptions,
              }
          ),
        };
      case "assistant":
        return {
          role: "assistant",
          content: message.content.map(
            (
              part,
            ): Exclude<
              Message.AssistantContentInput,
              string | readonly unknown[]
            > => {
              switch (part.type) {
                case "text":
                case "reasoning":
                  return {
                    type: part.type,
                    text: part.text,
                    providerMetadata: part.providerOptions,
                  };
                case "file":
                  return {
                    type: "media",
                    media: part.data,
                    mediaType: part.mediaType,
                    filename: part.filename,
                    providerMetadata: part.providerOptions,
                  };
                case "tool-call":
                  return {
                    type: part.type,
                    id: part.toolCallId,
                    name: part.toolName,
                    input: part.input,
                    providerMetadata: part.providerOptions,
                  };
                case "tool-result":
                  return toolResult(part);
              }
            },
          ),
        };
      case "tool":
        return {
          role: "tool",
          content: message.content.flatMap((part) =>
            part.type === "tool-result" ? [toolResult(part)] : []
          ),
        };
    }
  });
}

function toolResult(
  part: Extract<
    Extract<
      LanguageModelV3CallOptions["prompt"][number],
      { role: "tool" }
    >["content"][number],
    { type: "tool-result" }
  >,
) {
  const output = part.output;
  return ToolResultPart.make({
    id: part.toolCallId,
    name: part.toolName,
    result: "value" in output ? output.value : output.reason,
    resultType: output.type === "text" || output.type === "json"
      ? output.type
      : "error",
    providerMetadata: part.providerOptions,
  });
}

/** Adapt the OpenCode text transport to Triggerfish's existing single-call provider interface. */
export function openCodeLanguageModel(
  id: string,
  settings: TransportSettings,
  create: ModelFactory,
): LanguageModelV3 {
  const { fetch: send, body: _body, name, ...connection } = settings;
  const model = create(id, { ...connection, name, provider: name });
  const client = send ? AI.make({ fetch: send }) : ai;
  const request = (options: LanguageModelV3CallOptions) => ({
    model,
    messages: toMessages(options.prompt),
    tools: options.tools?.flatMap((tool) =>
      tool.type === "function"
        ? [{
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
        }]
        : []
    ),
    maxTokens: options.maxOutputTokens,
    temperature: options.temperature,
    native: options.providerOptions?.[name] ??
      options.providerOptions?.[model.provider],
  });
  return {
    specificationVersion: "v3",
    provider: name,
    modelId: id,
    supportedUrls: {},
    async doGenerate(options) {
      const result = await client.generate(request(options), {
        signal: options.abortSignal,
      });
      const content: LanguageModelV3Content[] = [];
      for (const part of result.message.content) {
        if (part.type === "tool-call") content.push(toolCall(part));
        if (part.type === "text" || part.type === "reasoning") {
          content.push({
            type: part.type,
            text: part.text,
            providerMetadata: part
              .providerMetadata as LanguageModelV3Content["providerMetadata"],
          });
        }
      }
      return {
        content,
        usage: toUsage(result.usage, model.provider),
        providerMetadata: toMetadata(result.usage),
        finishReason: {
          unified: finishReasons[result.finish.reason] ?? "other",
          raw: result.finish.raw,
        },
        warnings: [],
      };
    },
    doStream(options) {
      const events = client.stream(request(options), {
        signal: options.abortSignal,
      });
      const parts =
        (async function* (): AsyncGenerator<LanguageModelV3StreamPart> {
          for await (const part of events) {
            switch (part.type) {
              case "text-start":
              case "text-end":
              case "reasoning-start":
              case "reasoning-end":
                yield {
                  type: part.type,
                  id: part.id,
                  providerMetadata: part
                    .providerMetadata as LanguageModelV3Content[
                      "providerMetadata"
                    ],
                };
                break;
              case "text-delta":
              case "reasoning-delta":
                yield { type: part.type, id: part.id, delta: part.text };
                break;
              case "tool-call":
                yield toolCall(part);
                break;
              case "finish":
                yield {
                  type: "finish",
                  usage: toUsage(part.usage, model.provider),
                  providerMetadata: toMetadata(part.usage),
                  finishReason: {
                    unified: finishReasons[part.reason] ?? "other",
                    raw: part.raw,
                  },
                };
                break;
            }
          }
        })();
      return Promise.resolve({ stream: ReadableStream.from(parts) });
    },
  };
}
