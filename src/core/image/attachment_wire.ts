/**
 * Validates chat messages and attachments received over the wire.
 *
 * @module
 */

import type {
  ChatAttachment,
  ContentBlock,
  MessageContent,
} from "./content_blocks.ts";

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

function validThumbnail(thumbnail: unknown): thumbnail is string {
  return typeof thumbnail === "string" &&
    thumbnail.length <= Math.ceil(MAX_CHAT_THUMBNAIL_BYTES / 3) * 4 &&
    validBase64(thumbnail) &&
    base64ByteLength(thumbnail) <= MAX_CHAT_THUMBNAIL_BYTES;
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
    const origin =
      typeof block?.origin === "string" && block.origin.length <= 4096 &&
        !/[\p{Cc}]/u.test(block.origin)
        ? block.origin
        : undefined;
    const clipboard =
      origin === "clipboard" && typeof block.clipboardTicket === "string" &&
        /^[a-f0-9-]{36}$/.test(block.clipboardTicket)
        ? { clipboardTicket: block.clipboardTicket }
        : {};
    if (block?.type === "text" && typeof block.text === "string") {
      textLength += block.text.length;
      if (textLength > MAX_CHAT_MESSAGE_BYTES) return;
      if (block.text.trim()) {
        blocks.push({
          type: "text",
          text: block.text,
          ...clipboard,
          ...(origin === "clipboard" && { origin }),
        });
      }
      continue;
    }
    const intake = typeof block?.intakeTicket === "string" &&
        /^[a-f0-9-]{36}$/.test(block.intakeTicket)
      ? { intakeTicket: block.intakeTicket }
      : {};
    if (++attachments > MAX_CHAT_ATTACHMENTS) return;
    const thumbnail = block?.thumbnail;
    if (thumbnail !== undefined && !validThumbnail(thumbnail)) return;
    if (block?.type === "file") {
      if (!validAttachmentName(block.name) || !validBase64(block.data)) return;
      total += base64ByteLength(block.data);
      if (total > MAX_IMAGE_BYTES) return;
      blocks.push({
        type: "file",
        name: block.name,
        data: block.data,
        ...intake,
        ...clipboard,
        ...(origin && { origin }),
        ...(thumbnail && { thumbnail }),
      });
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
      ...(origin && { origin }),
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
