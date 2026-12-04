import {
  type DocumentResult,
  runDocumentWorker,
} from "./document_processing.ts";
import type { FileContentBlock } from "./content.ts";

let font: Promise<Uint8Array> | undefined;

export async function readDocument(
  file: FileContentBlock,
  textLimit: number,
  imageLimit: number,
): Promise<DocumentResult> {
  try {
    const officeFont = file.data.startsWith("JVBERi0")
      ? undefined
      : await (font ??= Deno.readFile(
        new URL("./fonts/LiberationSans-Regular.ttf", import.meta.url),
      ));
    const worker = new Worker(
      new URL("./document_worker.ts", import.meta.url).href,
      {
        type: "module",
        deno: { permissions: "none" },
      },
    );
    return await runDocumentWorker(worker, {
      data: file.data,
      font: officeFont,
      mode: "read",
      textLimit,
      imageLimit,
    });
  } catch {
    return { reading: { status: "unreadable", pages: [] } };
  }
}
