import type { FileContentBlock } from "./content.ts";

/** A document's model input, derived only from the attached bytes. */
export interface DocumentReading {
  status: "read" | "unreadable" | "password" | "limited";
  pages: { number: number; jpeg: string }[];
  omittedPages?: number;
}

export function previewableDocument(
  file: Pick<FileContentBlock, "name" | "data">,
): boolean {
  return /\.(pdf|docx?|pptx?|xlsx?)$/i.test(file.name) ||
    file.data.startsWith("JVBERi0");
}

export interface DocumentRequest {
  data: string;
  mode: "thumbnail" | "read";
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
      timeout = setTimeout(
        () => reject(new Error("Document processing timed out")),
        30_000,
      );
      worker.onmessage = (event) => resolve(event.data as DocumentResult);
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new Error(event.message));
      };
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}
