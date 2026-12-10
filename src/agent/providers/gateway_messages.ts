/**
 * Converts chat messages and model output for gateway providers.
 *
 * @module
 */

import type {
  LanguageModelV3Content,
  LanguageModelV3Prompt,
  LanguageModelV3ToolCallPart,
} from "@ai-sdk/provider";
import type { ModelContentBlock } from "../../core/image/content.ts";
import type { LlmMessage } from "../llm.ts";

type AssistantPart = Extract<
  LanguageModelV3Prompt[number],
  { role: "assistant" }
>["content"][number];

interface ProviderHistory {
  readonly route: object;
  readonly parts: AssistantPart[];
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toolPart(call: unknown): LanguageModelV3ToolCallPart | undefined {
  if (
    typeof call !== "object" || call === null || !("id" in call) ||
    typeof call.id !== "string"
  ) return;
  if ("function" in call) {
    const fn = call.function as
      | { name?: string; arguments?: string }
      | undefined;
    if (typeof fn?.name !== "string") return;
    return {
      type: "tool-call",
      toolCallId: call.id,
      toolName: fn.name,
      input: parseArguments(fn.arguments),
    };
  }
  if (
    "type" in call && call.type === "tool_use" && "name" in call &&
    typeof call.name === "string"
  ) {
    return {
      type: "tool-call",
      toolCallId: call.id,
      toolName: call.name,
      input: "input" in call ? call.input : {},
    };
  }
}

export function gatewayMessages(
  messages: readonly LlmMessage[],
  route: object,
): LanguageModelV3Prompt {
  const calls = new Map<string, string>();
  const prompt: LanguageModelV3Prompt = [];
  for (const raw of messages) {
    const message = raw as LlmMessage & {
      readonly tool_calls?: readonly unknown[];
      readonly tool_call_id?: string;
      readonly reasoningBlocks?: readonly ProviderHistory[];
    };
    const text = typeof message.content === "string"
      ? message.content
      : JSON.stringify(message.content ?? "");
    switch (message.role) {
      case "system":
        prompt.push({ role: "system", content: text });
        break;
      case "user":
        prompt.push({
          role: "user",
          content: Array.isArray(message.content)
            ? (message.content as ModelContentBlock[]).map((block) =>
              block.type === "image"
                ? {
                  type: "file",
                  data: block.source.data,
                  mediaType: block.source.media_type,
                }
                : { type: "text", text: block.text }
            )
            : [{ type: "text", text }],
        });
        break;
      case "assistant": {
        const replay = message.reasoningBlocks?.find((block) =>
          block.route === route
        );
        const parts: AssistantPart[] = replay?.parts ?? [
          ...(text.trim() ? [{ type: "text" as const, text }] : []),
          ...(message.tool_calls ?? []).flatMap((call) => {
            const part = toolPart(call);
            return part ? [part] : [];
          }),
        ];
        for (const part of parts) {
          if (part.type === "tool-call") {
            calls.set(part.toolCallId, part.toolName);
          }
        }
        if (parts.length) prompt.push({ role: "assistant", content: parts });
        break;
      }
      case "tool": {
        const id = message.tool_call_id;
        const name = id && calls.get(id);
        if (id && name) {
          prompt.push({
            role: "tool",
            content: [{
              type: "tool-result",
              toolCallId: id,
              toolName: name,
              output: { type: "text", value: text },
            }],
          });
        }
        break;
      }
    }
  }
  return prompt;
}

export function gatewayOutput(
  content: readonly LanguageModelV3Content[],
  route: object,
) {
  const parts: AssistantPart[] = [];
  const toolCalls = [];
  let text = "";
  let reasoning = "";
  for (const part of content) {
    if (part.type === "tool-call" && !part.providerExecuted) {
      toolCalls.push({
        type: "function",
        id: part.toolCallId,
        function: { name: part.toolName, arguments: part.input },
      });
      parts.push({
        type: part.type,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: parseArguments(part.input),
        providerOptions: part.providerMetadata,
      });
    }
    if (part.type === "text" || part.type === "reasoning") {
      parts.push({
        type: part.type,
        text: part.text,
        providerOptions: part.providerMetadata,
      });
      if (part.type === "text") text += part.text;
      else reasoning += part.text;
    }
  }
  const reasoningBlocks: ProviderHistory[] =
    parts.some((part) => part.type !== "text") ? [{ route, parts }] : [];
  return { content: text, toolCalls, reasoning, reasoningBlocks };
}
