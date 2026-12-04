import {transcribeAttachment} from "./local_documents.ts";
import {structuredAttachment,type AttachmentQuery} from "./structured_attachment.ts";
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
  query:AttachmentQuery={},
): Promise<DocumentResult> {
  try {
    if(/\.(mp3|wav|m4a)$/i.test(file.name)){
      const text=file.excerpt??await transcribeAttachment(file);
      return {excerpt:text.slice(0,textLimit),reading:{status:text.length>textLimit?"limited":"read",pages:[]}};
    }
    const structured=await structuredAttachment(file,textLimit,imageLimit,query); if(structured)return structured;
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
      svgWasm:file.name.toLowerCase().endsWith(".svg")?await Deno.readFile(new URL("./assets/resvg.wasm",import.meta.url)):undefined,
      ...query, name:file.name, data: file.data,
      font: officeFont,
      mode: "read",
      textLimit,
      imageLimit,
    });
  } catch {
    return { reading: { status: "unreadable", pages: [] } };
  }
}
