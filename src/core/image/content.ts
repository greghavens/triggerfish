/**
 * Shared content block types for multimodal messages.
 *
 * Follows the Anthropic content block format, which is already used by
 * `src/image/tools.ts` for vision requests. These types are the canonical
 * representation used across all layers: orchestrator, providers, gateway,
 * compactor, and UI.
 *
 * @module
 */

import type { Result } from "../types/classification.ts";

/** A text content block. */
export interface TextContentBlock {
  readonly type: "text";
  readonly text: string;
}

/** An image content block with base64-encoded data. */
export interface ImageContentBlock {
  readonly type: "image";
  readonly source: {
    readonly type: "base64";
    readonly media_type: string;
    readonly data: string;
  };
}

/** A content block in a message. */
export type ContentBlock = TextContentBlock | ImageContentBlock;

/** Message content: either a plain string or an array of content blocks. */
export type MessageContent = string | readonly ContentBlock[];

/** Maximum image size accepted by imageBlock (10 MB). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const CHAT_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

/** Read a chat message from the wire, with a bounded total image payload. */
export function parseChatContent(value: unknown): MessageContent | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!Array.isArray(value) || value.length === 0) return;
  const blocks: ContentBlock[] = [];
  let total = 0;
  for (const block of value) {
    if (block?.type === "text" && typeof block.text === "string") {
      if (block.text.trim()) blocks.push({ type: "text", text: block.text });
      continue;
    }
    const source = block?.source;
    if (
      block?.type !== "image" || source?.type !== "base64" ||
      !CHAT_IMAGE_MEDIA_TYPES.some((type) => type === source.media_type) ||
      typeof source.data !== "string" || source.data.length === 0 ||
      source.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data)
    ) return;
    total += source.data.length / 4 * 3 -
      (source.data.endsWith("==") ? 2 : source.data.endsWith("=") ? 1 : 0);
    if (total > MAX_IMAGE_BYTES) return;
    blocks.push({
      type: "image",
      source: { type: "base64", media_type: source.media_type, data: source.data },
    });
  }
  return blocks.length ? blocks : undefined;
}

export function chatMessageText(content: MessageContent): string {
  return extractText(content) || (hasImages(content) ? "Image attached" : "");
}

/**
 * Normalize message content to an array of content blocks.
 *
 * If content is a string, wraps it in a single TextContentBlock.
 * If already an array, returns it unchanged.
 *
 * @param content - Message content to normalize
 * @returns Array of content blocks
 */
export function normalizeContent(
  content: MessageContent,
): readonly ContentBlock[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return content;
}

/**
 * Extract all text from message content.
 *
 * For strings, returns the string directly. For content block arrays,
 * concatenates all text blocks separated by newlines.
 *
 * @param content - Message content to extract text from
 * @returns Plain text representation
 */
export function extractText(content: MessageContent): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .filter((block): block is TextContentBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/**
 * Check whether message content contains any image blocks.
 *
 * @param content - Message content to check
 * @returns true if content contains at least one image block
 */
export function hasImages(content: MessageContent): boolean {
  if (typeof content === "string") {
    return false;
  }
  return content.some((block) => block.type === "image");
}

/**
 * Create an image content block from raw binary data.
 *
 * Returns an error if the data exceeds MAX_IMAGE_BYTES.
 *
 * @param data - Raw image bytes
 * @param mimeType - MIME type (e.g. "image/png", "image/jpeg")
 * @returns Result containing an ImageContentBlock with base64-encoded data, or an error string
 */
export function imageBlock(
  data: Uint8Array,
  mimeType: string,
): Result<ImageContentBlock, string> {
  if (data.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error:
        `Image too large: ${data.length} bytes exceeds ${MAX_IMAGE_BYTES} byte limit`,
    };
  }
  // Encode in chunks to avoid call stack overflow on large images
  const CHUNK_SIZE = 8192;
  let base64 = "";
  for (let i = 0; i < data.length; i += CHUNK_SIZE) {
    const chunk = data.subarray(i, Math.min(i + CHUNK_SIZE, data.length));
    base64 += String.fromCharCode(...chunk);
  }
  base64 = btoa(base64);

  return {
    ok: true,
    value: {
      type: "image",
      source: {
        type: "base64",
        media_type: mimeType,
        data: base64,
      },
    },
  };
}
