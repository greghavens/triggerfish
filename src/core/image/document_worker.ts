/// <reference lib="deno.worker" />
import { PDFiumLibrary, type PDFiumPage } from "@hyzyla/pdfium/inline";
import { Ream } from "reamkit";
import jpeg from "jpeg-js";
import type { DocumentRequest, DocumentResult } from "./document_processing.ts";

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

async function renderPage(page: PDFiumPage, thumbnail: boolean) {
  const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
  if (!(w > 0 && h > 0)) throw Error("Invalid page dimensions");
  const scale = thumbnail
    ? Math.min(244 / Math.min(w, h), 1600 / Math.max(w, h))
    : 1440 / Math.max(w, h);
  return page.render({ scale, colorSpace: "RGBA" });
}

async function thumbnail(page: PDFiumPage) {
  const bitmap = await renderPage(page, true);
  const side = Math.min(bitmap.width, bitmap.height);
  const x = Math.floor((bitmap.width - side) / 2),
    y = Math.floor((bitmap.height - side) / 2);
  const data = new Uint8ClampedArray(side * side * 4);
  for (let row = 0; row < side; row++) {
    const start = ((y + row) * bitmap.width + x) * 4;
    data.set(bitmap.data.subarray(start, start + side * 4), row * side * 4);
  }
  return { side, pixels: data };
}

async function processDocument(
  request: DocumentRequest,
): Promise<DocumentResult> {
  const result: DocumentResult = { reading: { status: "read", pages: [] } };
  let data: Uint8Array = Uint8Array.from(
    atob(request.data),
    (c) => c.charCodeAt(0),
  );
  if (!new TextDecoder().decode(data.subarray(0, 1024)).includes("%PDF-")) {
    const office = Ream.parse(data);
    if (
      request.mode === "read" &&
      office.sheet?.sheets.some((sheet) =>
        sheet.grid.cells.some((cell) => cell.rawValue || cell.inlineText)
      )
    ) {
      const markdown = new TextDecoder().decode(await office.convert("md"));
      if (markdown.trim()) {
        result.excerpt = markdown.slice(0, request.textLimit);
        if (markdown.length > request.textLimit) {
          result.reading.status = "limited";
        }
        return result;
      }
    }
    if (!request.font) throw Error("Office rendering requires a local font");
    data = await office.convert("pdf", { fonts: { regular: request.font } });
  }
  const pdfium = await PDFiumLibrary.init({ disableBase64Warning: true });
  try {
    const pdf = await pdfium.loadDocument(data);
    try {
      let text = "", imageBudget = request.imageLimit;
      for (let i = 0; i < pdf.getPageCount(); i++) {
        const page = pdf.getPage(i);
        try {
          if (request.mode === "thumbnail") {
            result.thumbnail = await thumbnail(page);
            return result;
          }
          const words = page.getText().trim();
          if (words) {
            const entry = `[Page ${i + 1}]\n${words}\n`;
            const space = Math.max(0, request.textLimit - text.length);
            text += entry.slice(0, space);
            if (entry.length > space) result.reading.status = "limited";
          } else {
            if (result.reading.pages.length < 8 && imageBudget > 0) {
              const image = base64(
                jpeg.encode(await renderPage(page, false), 80).data,
              );
              if (image.length <= imageBudget) {
                result.reading.pages.push({ number: i + 1, jpeg: image });
                imageBudget -= image.length;
                continue;
              }
            }
            result.reading.omittedPages = (result.reading.omittedPages ?? 0) +
              1;
            result.reading.status = "limited";
          }
        } finally {
          page.close();
        }
      }
      result.excerpt = text.trim() || undefined;
      return result;
    } finally {
      pdf.destroy();
    }
  } finally {
    pdfium.destroy();
  }
}

self.onmessage = async (event: MessageEvent<DocumentRequest>) => {
  try {
    self.postMessage(await processDocument(event.data));
  } catch (error) {
    const password = /password|encrypted/i.test(String(error));
    self.postMessage({
      reading: { status: password ? "password" : "unreadable", pages: [] },
    });
  }
};
