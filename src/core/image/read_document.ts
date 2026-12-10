/**
 * Reads document content within the requested limits.
 *
 * @module
 */

import { transcribeAttachment } from "./local_documents.ts";
import {
  type AttachmentQuery,
  structuredAttachment,
} from "./structured_attachment.ts";
import type { DocumentResult } from "./document_processing.ts";
import type { FileContentBlock } from "./content.ts";
import { inspectDocumentBytes } from "./document_reader.ts";

export async function readDocument(
  file: FileContentBlock,
  textLimit: number,
  imageLimit: number,
  query: AttachmentQuery = {},
  signal?: AbortSignal,
): Promise<DocumentResult> {
  try {
    if (/\.(mp3|wav|m4a)$/i.test(file.name)) {
      const complete = file.documentReading?.status === "read"
        ? file.excerpt
        : undefined;
      const transcript = complete ?? await transcribeAttachment(file, signal);
      const lines = transcript.split("\n");
      const start = (query.start ?? 1) - 1;
      const selected = lines.slice(
        start,
        query.count === undefined ? undefined : start + query.count,
      ).join("\n");
      return {
        excerpt: selected.slice(0, textLimit),
        reading: {
          status: selected.length > textLimit ? "limited" : "read",
          pages: [],
        },
      };
    }
    const structured = await structuredAttachment(
      file,
      textLimit,
      imageLimit,
      query,
    );
    if (structured) return structured;
    return await inspectDocumentBytes({
      ...query,
      name: file.name,
      data: file.data,
      mode: "read",
      textLimit,
      imageLimit,
    }, signal);
  } catch {
    signal?.throwIfAborted();
    return { reading: { status: "unreadable", pages: [] } };
  }
}
