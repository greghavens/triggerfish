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

import { encodeImageBytes } from "./base64.ts";
import type {
  ChatAttachment,
  ContentBlock,
  ImageContentBlock,
  MessageContent,
  TextContentBlock,
} from "./content_blocks.ts";
import { previewableDocument } from "./document_processing.ts";
import type { Result } from "../types/classification.ts";

import { MAX_IMAGE_BYTES } from "./attachment_wire.ts";

export {
  attachmentBytes,
  base64ByteLength,
  CHAT_IMAGE_MEDIA_TYPES,
  chatImageMediaType,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_FRAME_BYTES,
  MAX_CHAT_MESSAGE_BYTES,
  MAX_CHAT_THUMBNAIL_BYTES,
  MAX_IMAGE_BYTES,
  parseChatContent,
  validAttachmentName,
} from "./attachment_wire.ts";

export type {
  ChatAttachment,
  ChatFileSource,
  ContentBlock,
  FileContentBlock,
  ImageContentBlock,
  MessageContent,
  ModelContentBlock,
  TextContentBlock,
} from "./content_blocks.ts";

export function chatMessageText(content: MessageContent): string {
  const files = chatAttachments(content).map(({ name }) => name);
  return [extractText(content), ...files].filter(Boolean).join("\n");
}

export interface ChatAttachmentPreview {
  readonly name: string;
  readonly kind: "file" | "image";
  readonly thumbnail?: string;
  readonly original?: { readonly messageId: string; readonly index: number };
}

export function chatAttachments(
  content: MessageContent,
  messageId?: string,
): ChatAttachmentPreview[] {
  if (typeof content === "string") return [];
  return content.flatMap((block, index): ChatAttachmentPreview[] => {
    if (block.type === "text") return [];
    return [{
      name: block.name ?? "Image attached",
      kind: block.type,
      ...(block.thumbnail &&
        { thumbnail: block.thumbnail }),
      ...(messageId && (block.type === "image"
        ? block.thumbnailVersion !== 2
        : !block.thumbnail && previewableDocument(block)) &&
        { original: { messageId, index } }),
    }];
  });
}

export function markClipboardText(
  content: MessageContent,
  clipboardTicket?: string,
): MessageContent {
  return normalizeContent(content).map((block) => {
    if (block.type !== "text") return block;
    return {
      ...block,
      origin: "clipboard" as const,
      ...(clipboardTicket && { clipboardTicket }),
    };
  });
}

export function buildChatContent(
  text: string,
  attachments: readonly ChatAttachment[],
): MessageContent {
  const caption = text.trim();
  if (!attachments.length) return caption;
  return caption
    ? [...attachments, { type: "text", text: caption }]
    : [...attachments];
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

/** Replace the text while preserving attachments and clipboard classification. */
export function editChatText(content: MessageContent, text: string, clipboard = false): MessageContent {
  if (typeof content === "string") return clipboard ? markClipboardText(text) : text;
  if (!clipboard && text === extractText(content)) return content;
  const classified = clipboard || content.some((block) => block.type === "text" && block.origin === "clipboard");
  const attachments = content.filter((block) => block.type !== "text");
  return text ? [...attachments, { type: "text", text, ...(classified && { origin: "clipboard" as const }) }] : attachments;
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
  const base64 = encodeImageBytes(data);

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
