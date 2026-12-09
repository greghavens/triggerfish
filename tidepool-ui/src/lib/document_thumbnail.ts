import svgWasmUrl from "../../../src/core/image/assets/resvg.wasm?url&inline";
import DocumentWorker from "../../../src/core/image/document_worker.ts?worker&inline";
import fontUrl from "../../../src/core/image/fonts/LiberationSans-Regular.ttf?url&inline";
import { encodeThumbnail } from "./thumbnail_encoding.js";
import { runDocumentWorker } from "../../../src/core/image/document_processing.ts";

// Decode one local draft at a time, including during a multi-file drop.
let pending = Promise.resolve();
export function documentThumbnail(data: string,name?:string): Promise<string | undefined> {
  const work = pending.then(async () => {
    const font = data.startsWith("JVBERi0") ? undefined : new Uint8Array(await (await fetch(fontUrl)).arrayBuffer());
    const svgWasm = name?.toLowerCase().endsWith(".svg")
      ? new Uint8Array(await (await fetch(svgWasmUrl)).arrayBuffer()) : undefined;
    const result = await runDocumentWorker(new DocumentWorker(), {
      svgWasm,
      name,data, font, mode: "thumbnail", textLimit: 0, imageLimit: 0,
    });
    if (!result.thumbnail) return undefined;
    const { side, pixels } = result.thumbnail;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.putImageData(new ImageData(pixels, side, side), 0, 0);
    return encodeThumbnail(canvas);
  }).catch(() => undefined);
  pending = work.then(() => {});
  return work;
}
