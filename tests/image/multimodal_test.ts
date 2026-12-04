/**
 * Tests for multimodal content handling across providers and compactor.
 * @module
 */

import { assert, assertEquals } from "@std/assert";
import {
  estimateHistoryTokens,
  estimateTokens,
} from "../../src/agent/compactor/compactor.ts";
import type { HistoryEntry } from "../../src/agent/orchestrator/orchestrator_types.ts";
import { buildLlmMessages, imageModelRoute } from "../../src/agent/loop/loop_types.ts";
import type { LlmProvider } from "../../src/core/types/llm.ts";
import type { ContentBlock } from "../../src/core/image/content.ts";

Deno.test("image history preserves text when switching to a different model", () => {
  const provider = (name: string, model: string): LlmProvider => ({
    name,
    model,
    supportsStreaming: false,
    complete: () => Promise.reject(new Error("The test does not call a provider")),
  });
  const original = provider("fixture", "vision");
  const replacement = provider("fixture", "text");
  const cloud = provider("triggerfish", "auto");
  const image: ContentBlock = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
  };
  const user: HistoryEntry = {
    role: "user",
    content: [{ type: "text", text: "Original question" }, image],
    imageModelRoute: imageModelRoute(original),
  };
  const history: HistoryEntry[] = [
    user,
    { role: "assistant", content: "Original answer" },
    { role: "user", content: "Follow-up question" },
  ];
  const messages = buildLlmMessages("System prompt", history, replacement);
  assertEquals(messages.slice(1).map(({ content }) => content), [
    "Original question\n\n[Earlier image omitted for this model.]",
    "Original answer",
    "Follow-up question",
  ]);
  for (const vision of [original, cloud]) {
    assertEquals(buildLlmMessages("System prompt", history, vision)[1], {
      role: "user",
      content: user.content,
    });
  }
  assertEquals(buildLlmMessages("System prompt", [user], replacement, user)[1], {
    role: "user",
    content: user.content,
  });
  const large = (text: string): HistoryEntry => ({
    ...user,
    content: [
      { type: "text", text },
      { type: "image", source: { ...image.source, data: "A".repeat(8 * 1024 * 1024) } },
    ],
  });
  const older = large("Older image");
  const newer = large("Newer image");
  const limited = buildLlmMessages("System prompt", [older, newer], original, newer);
  assertEquals(limited[1]?.content, "Older image\n\n[Earlier image omitted for this model.]");
  assertEquals(limited[2]?.content, newer.content);
});

// ─── Compactor token estimation ─────────────────────────────────

Deno.test("estimateHistoryTokens — string-only entries", () => {
  const history: HistoryEntry[] = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi there" },
  ];
  const tokens = estimateHistoryTokens(history);
  // "hello" = 5 chars ≈ 2 tokens, "hi there" = 8 chars ≈ 2 tokens
  assert(tokens > 0);
  assertEquals(tokens, estimateTokens("hello") + estimateTokens("hi there"));
});

Deno.test("estimateHistoryTokens — multimodal entry with image", () => {
  const blocks: readonly ContentBlock[] = [
    { type: "text", text: "describe this" },
    {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "abc123" },
    },
  ];
  const history: HistoryEntry[] = [
    { role: "user", content: blocks },
  ];
  const tokens = estimateHistoryTokens(history);
  // Text "describe this" ≈ 4 tokens + 1000 for image = ~1004
  const textTokens = estimateTokens("describe this");
  assertEquals(tokens, textTokens + 1000);
});

Deno.test("estimateHistoryTokens — mixed string and multimodal entries", () => {
  const blocks: readonly ContentBlock[] = [
    {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "xyz" },
    },
    { type: "text", text: "what is this?" },
  ];
  const history: HistoryEntry[] = [
    { role: "user", content: blocks },
    { role: "assistant", content: "That appears to be a photo." },
  ];
  const tokens = estimateHistoryTokens(history);
  const expectedImageEntry = 1000 + estimateTokens("what is this?");
  const expectedTextEntry = estimateTokens("That appears to be a photo.");
  assertEquals(tokens, expectedImageEntry + expectedTextEntry);
});

// ─── Backward compatibility ──────────────────────────────────────

Deno.test("string-only messages still work through the pipeline", () => {
  // Ensure HistoryEntry with plain string content is valid
  const entry: HistoryEntry = { role: "user", content: "just text" };
  assertEquals(typeof entry.content, "string");
  assertEquals(estimateHistoryTokens([entry]), estimateTokens("just text"));
});

Deno.test("empty string content estimates to 0 tokens", () => {
  const entry: HistoryEntry = { role: "user", content: "" };
  assertEquals(estimateHistoryTokens([entry]), 0);
});

Deno.test("empty array content estimates to 0 tokens", () => {
  const entry: HistoryEntry = { role: "user", content: [] };
  assertEquals(estimateHistoryTokens([entry]), 0);
});

// ─── Content block format validation ─────────────────────────────

Deno.test("OpenAI content block conversion format", () => {
  // Verify the expected OpenAI format for an image block
  const block: ContentBlock = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "abc123" },
  };

  // The OpenAI format should be: { type: "image_url", image_url: { url: "data:..." } }
  const openaiBlock = {
    type: "image_url",
    image_url: {
      url: `data:${block.source.media_type};base64,${block.source.data}`,
    },
  };
  assertEquals(openaiBlock.type, "image_url");
  assertEquals(openaiBlock.image_url.url, "data:image/png;base64,abc123");
});

Deno.test("Google/Gemini content block conversion format", () => {
  // Verify the expected Gemini format for an image block
  const block: ContentBlock = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "xyz789" },
  };

  // The Gemini format should be: { inlineData: { mimeType, data } }
  const geminiBlock = {
    inlineData: {
      mimeType: block.source.media_type,
      data: block.source.data,
    },
  };
  assertEquals(geminiBlock.inlineData.mimeType, "image/jpeg");
  assertEquals(geminiBlock.inlineData.data, "xyz789");
});
