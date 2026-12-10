/**
 * Document reader requests, results, and attachment preview eligibility.
 *
 * @module
 */

import type { FileContentBlock } from "./content_blocks.ts";

/** A document's model input, derived only from the attached bytes. */
export interface DocumentReading {
  status: "read" | "unreadable" | "password" | "limited";
  pages: { number: number; jpeg: string; mediaType?: "image/png"|"image/jpeg" }[];
  omittedPages?: number;
}

export function previewableDocument(
  file: Pick<FileContentBlock, "name" | "data">,
): boolean {
  return /\.(pdf|docx?|pptx?|xlsx?|heic|heif|svg|odt|odp|ods|rtf)$/i.test(file.name) ||
    file.data.startsWith("JVBERi0");
}

export interface DocumentRequest {
  data: string;
  mode: "thumbnail" | "read";
  page?: number;
  visual?: boolean;
  name?:string;
  sheet?:string; start?:number; count?:number; column?:string;
  svgWasm?:Uint8Array;
  font?: Uint8Array;
  textLimit: number;
  imageLimit: number;
}

export interface DocumentResult {
  reading: DocumentReading;
  excerpt?: string;
  thumbnail?: { side: number; pixels: Uint8ClampedArray<ArrayBuffer> };
}

/** Parsing runs off-thread and may be terminated even if the decoder is blocked. */
export async function runDocumentWorker(
  worker: Worker,
  request: DocumentRequest,
): Promise<DocumentResult> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<DocumentResult>((resolve, reject) => {
      let partial: DocumentResult | undefined;
      timeout = setTimeout(
        () => partial ? resolve(partial) : reject(new Error("Document processing timed out")),
        30_000,
      );
      worker.onmessage = (event) => {
        if (event.data.partial) partial = event.data.partial;
        else resolve(event.data as DocumentResult);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        if (partial) resolve(partial); else reject(new Error(event.message));
      };
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}
