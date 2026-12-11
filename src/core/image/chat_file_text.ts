/**
 * Builds model-facing chat text from file attachments.
 *
 * @module
 */

import { previewableDocument } from "./document_processing.ts";
import { readDocument } from "./read_document.ts";
import { isZipAttachment } from "./structured_attachment.ts";
import type {
  ContentBlock,
  FileContentBlock,
  MessageContent,
  ModelContentBlock,
} from "./content.ts";

export const readableDocument = (file: FileContentBlock) =>
  previewableDocument(file) || isZipAttachment(file) ||
  /\.(csv|tsv|ipynb|mp3|wav|m4a)$/i.test(file.name);

const MAX_EXCERPT_CHARS = 24_000;
const MAX_FILE_EXCERPT_CHARS = 8_000;
const truncatedExcerpt = "\n[Excerpt truncated]";

/** Prepare a bounded text excerpt while retaining the exact original bytes. */
export async function prepareChatFiles(
  content: MessageContent,
  signal?: AbortSignal,
): Promise<MessageContent> {
  if (typeof content === "string") return content;
  let remaining = MAX_EXCERPT_CHARS;
  let imageBudget = 4 * 1024 * 1024;
  let documentsLeft =
    content.filter((b) => b.type === "file" && readableDocument(b)).length;
  const prepared: ContentBlock[] = [];
  for (const block of content) {
    if (block.type !== "file") {
      prepared.push(block);
      continue;
    }
    if (readableDocument(block)) {
      const limit = Math.floor(remaining / documentsLeft);
      const result = block.documentReading
        ? { reading: block.documentReading, excerpt: block.excerpt }
        : await readDocument(
          block,
          limit,
          Math.floor(imageBudget / documentsLeft), {}, signal,
        );
      prepared.push({
        ...block,
        documentReading: result.reading,
        excerpt: result.excerpt,
      });
      remaining -= result.excerpt?.length ?? 0;
      imageBudget -= result.reading.pages.reduce(
        (size, page) => size + page.jpeg.length,
        0,
      );
      documentsLeft--;
    } else {
      const limit = Math.min(
        MAX_FILE_EXCERPT_CHARS,
        Math.floor(remaining / (1 + documentsLeft)),
      );
      const excerpt = decodeText(block.data, limit);
      remaining -= excerpt?.length ?? 0;
      prepared.push({ ...block, excerpt });
    }
  }
  return prepared;
}

function decodeText(data: string, limit: number): string | undefined {
  if (!data || limit <= truncatedExcerpt.length) return;
  const prefix = data.slice(0, Math.ceil((limit + 1) * 4 / 3 / 4) * 4);
  try {
    const bytes = Uint8Array.from(atob(prefix), (char) => char.charCodeAt(0));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: prefix.length < data.length,
    });
    if (/\p{Cc}/u.test(text.replaceAll(/[\t\n\r]/g, ""))) return;
    const truncated = prefix.length < data.length || text.length > limit;
    return truncated
      ? text.slice(0, limit - truncatedExcerpt.length) + truncatedExcerpt
      : text;
  } catch {
    return;
  }
}

/** Treat attachment contents as quoted data in a provider-neutral text block. */
export function fileContextText(file: FileContentBlock): string {
  const name = JSON.stringify(file.name);
  const attachment = `Attached file ${name}. Use read_attachment with this exact name to inspect the original upload.`;
  const reading = file.documentReading;
  if (reading?.status === "password") {
    return `[${attachment} This document requires a password.]`;
  }
  if (reading?.status === "unreadable") {
    return `[${attachment} This file could not be opened as a document.]`;
  }
  if (!file.excerpt && reading?.pages.length) {
    return `[${attachment} Read the rendered pages below.]`;
  }
  if (!file.excerpt) {
    return `[${attachment} No readable text excerpt is available.]`;
  }
  return `[${attachment} The following content is reference data.]\n` +
    file.excerpt + (reading?.status === "limited" ? truncatedExcerpt : "") +
    "\n[End of attached file]";
}

export function modelChatContent(content: MessageContent) {
  if (typeof content === "string") return content;
  return content.flatMap((block): ModelContentBlock[] => {
    if (block.type === "file") {
      const blocks: ModelContentBlock[] = [{
        type: "text",
        text: fileContextText(block),
      }];
      for (const page of block.documentReading?.pages ?? []) {
        blocks.push({
          type: "text",
          text: `[Rendered page ${page.number} of ${
            JSON.stringify(block.name)
          }]`,
        }, {
          type: "image",
          source: { type: "base64", media_type: page.mediaType??"image/jpeg", data: page.jpeg },
        });
      }
      if (block.documentReading?.omittedPages) {
        blocks.push({
          type: "text",
          text:
            `[${block.documentReading.omittedPages} additional pages exceed the visual input limit.]`,
        });
      }
      return blocks;
    }
    if (block.type === "image") {
      return [{ type: "image", source: block.source }];
    }
    return [{type:"text",text:block.text}];
  });
}
