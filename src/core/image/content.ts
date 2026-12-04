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

import { previewableDocument, type DocumentReading } from "./document_processing.ts";
import type { Result } from "../types/classification.ts";

/** Source metadata used to classify an attachment before admitting it to a draft. */
export interface ChatFileSource {
  readonly clipboardImage?: true;
  readonly name: string;
  readonly origin?: string;
}

/** A text content block. */
export interface TextContentBlock {
  readonly clipboardTicket?: string;
  readonly origin?: "clipboard";
  readonly type: "text";
  readonly text: string;
}

/** An image content block with base64-encoded data. */
export interface ImageContentBlock {
  readonly intakeTicket?: string;
  readonly clipboardTicket?: string;
  readonly origin?: string;
  readonly type: "image";
  readonly name?: string;
  readonly thumbnail?: string;
  readonly thumbnailVersion?: 2;
  readonly source: {
    readonly type: "base64";
    readonly media_type: string;
    readonly data: string;
  };
}

/** An original file attached to a chat message. */
export interface FileContentBlock {
  readonly intakeTicket?: string;
  readonly clipboardTicket?: string;
  readonly origin?: string;
  readonly documentReading?: DocumentReading;
  readonly thumbnail?: string;
  readonly type: "file";
  readonly name: string;
  readonly data: string;
  /** Bounded text extracted by the gateway. */
  readonly excerpt?: string;
}

export type ChatAttachment = ImageContentBlock | FileContentBlock;

/** A content block in a message. */
export type ModelContentBlock = TextContentBlock | ImageContentBlock;
export type ContentBlock = ModelContentBlock | FileContentBlock;

/** Message content: either a plain string or an array of content blocks. */
export type MessageContent = string | readonly ContentBlock[];

/** Maximum image size accepted by imageBlock (10 MB). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CHAT_ATTACHMENTS = 16;
export const MAX_CHAT_THUMBNAIL_BYTES = 48 * 1024;
export const MAX_CHAT_MESSAGE_BYTES = 256 * 1024;
export const MAX_CHAT_FRAME_BYTES = MAX_CHAT_MESSAGE_BYTES +
  Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4 * MAX_CHAT_ATTACHMENTS +
  Math.ceil(MAX_CHAT_THUMBNAIL_BYTES / 3) * 4 * MAX_CHAT_ATTACHMENTS;

export const CHAT_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export function chatImageMediaType(
  name: string,
  mediaType?: string,
): string | undefined {
  const declared = CHAT_IMAGE_MEDIA_TYPES.find((type) =>
    type === mediaType?.toLowerCase()
  );
  if (declared) return declared;
  const dot = name.lastIndexOf(".");
  if (dot === -1) return;
  const extension = name.slice(dot + 1).toLowerCase();
  const inferred = "image/" + (extension === "jpg" ? "jpeg" : extension);
  return CHAT_IMAGE_MEDIA_TYPES.find((type) => type === inferred);
}

export function validAttachmentName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 255 &&
    name.trim().length > 0 && name !== "." && name !== ".." &&
    !/[\\/\p{Cc}\p{Cf}]/u.test(name);
}

function validBase64(data: unknown): data is string {
  return typeof data === "string" && data.length % 4 === 0 &&
    (data.length === 0 || /^[A-Za-z0-9+/]+={0,2}$/.test(data));
}

export function base64ByteLength(data: string): number {
  return data.length / 4 * 3 -
    (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

export function attachmentBytes(attachment: ChatAttachment): number {
  return base64ByteLength(
    attachment.type === "image" ? attachment.source.data : attachment.data,
  );
}

/** Read a chat message from the wire, with a bounded attachment payload. */
export function parseChatContent(value: unknown): MessageContent | undefined {
  if (typeof value === "string") {
    return value.length <= MAX_CHAT_MESSAGE_BYTES
      ? value.trim() || undefined
      : undefined;
  }
  if (!Array.isArray(value) || value.length === 0) return;
  const blocks: ContentBlock[] = [];
  let total = 0;
  let attachments = 0;
  let textLength = 0;
  for (const block of value) {
    const origin = typeof block?.origin === "string" && block.origin.length <= 4096 && !/[\p{Cc}]/u.test(block.origin) ? block.origin : undefined;
    const clipboard = origin === "clipboard" && typeof block.clipboardTicket === "string" && /^[a-f0-9-]{36}$/.test(block.clipboardTicket) ? {clipboardTicket:block.clipboardTicket} : {};
    if (block?.type === "text" && typeof block.text === "string") {
      textLength += block.text.length;
      if (textLength > MAX_CHAT_MESSAGE_BYTES) return;
      if (block.text.trim()) blocks.push({ type: "text", text: block.text, ...clipboard, ...(origin==="clipboard" && {origin}) });
      continue;
    }
    const intake = typeof block?.intakeTicket === "string" && /^[a-f0-9-]{36}$/.test(block.intakeTicket)
      ? {intakeTicket: block.intakeTicket} : {};
    if (++attachments > MAX_CHAT_ATTACHMENTS) return;
    const thumbnail = block?.thumbnail;
    if (
      thumbnail !== undefined && (
        typeof thumbnail !== "string" ||
        thumbnail.length > Math.ceil(MAX_CHAT_THUMBNAIL_BYTES / 3) * 4 ||
        !validBase64(thumbnail) ||
        base64ByteLength(thumbnail) > MAX_CHAT_THUMBNAIL_BYTES
      )
    ) return;
    if (block?.type === "file") {
      if (!validAttachmentName(block.name) || !validBase64(block.data)) return;
      total += base64ByteLength(block.data);
      if (total > MAX_IMAGE_BYTES) return;
      blocks.push({ type: "file", name: block.name, data: block.data, ...intake, ...clipboard, ...(origin && {origin}), ...(thumbnail && { thumbnail }) });
      continue;
    }
    const source = block?.source;
    if (
      block?.type !== "image" || source?.type !== "base64" ||
      !CHAT_IMAGE_MEDIA_TYPES.some((type) => type === source.media_type) ||
      !validBase64(source.data) || source.data.length === 0 ||
      (block.name !== undefined && !validAttachmentName(block.name))
    ) return;
    total += base64ByteLength(source.data);
    if (total > MAX_IMAGE_BYTES) return;
    blocks.push({
      type: "image",
      ...intake,
      ...clipboard,
      ...(origin && {origin}),
      ...(block.name !== undefined && { name: block.name }),
      ...(thumbnail && { thumbnail }),
      ...(thumbnail && block.thumbnailVersion === 2 && { thumbnailVersion: 2 }),
      source: {
        type: "base64",
        media_type: source.media_type,
        data: source.data,
      },
    });
  }
  return blocks.length ? blocks : undefined;
}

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
      ...(messageId && (block.type === "image" ? block.thumbnailVersion !== 2 : !block.thumbnail && previewableDocument(block)) &&
        { original: { messageId, index } }),
    }];
  });
}

export function markClipboardText(content: MessageContent, clipboardTicket?:string): MessageContent {
  if (typeof content==="string") return [{type:"text",text:content,origin:"clipboard", ...(clipboardTicket && {clipboardTicket})}];
  return content.map(b=>b.type==="text"?{...b,origin:"clipboard" as const, ...(clipboardTicket && {clipboardTicket})}:b);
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
