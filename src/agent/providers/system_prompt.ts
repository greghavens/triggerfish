/**
 * Shared system prompt extraction for providers that take the system prompt
 * as a separate request field rather than inline in the message list.
 *
 * @module
 */

import type { LlmMessage } from "../llm.ts";

/**
 * Extract the first system message's content as a single string.
 *
 * Only the first `role: "system"` message is used; later system messages
 * are ignored. String content is returned as-is and any other content is
 * JSON-stringified.
 *
 * @param messages - Conversation messages
 * @returns The system prompt, or undefined when no system message exists
 */
export function extractFirstSystemPrompt(
  messages: readonly LlmMessage[],
): string | undefined {
  const systemMessage = messages.find((m) => m.role === "system");
  if (!systemMessage) return undefined;
  return typeof systemMessage.content === "string"
    ? systemMessage.content
    : JSON.stringify(systemMessage.content);
}
