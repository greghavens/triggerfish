/// <reference lib="deno.worker" />
/**
 * Extracts document content and previews inside the parser worker.
 *
 * @module
 */

import { encodeImageBytes } from "./base64.ts";
import { checkDocumentArchive } from "./document_archive.ts";
import { resizePixels, visualAttachment } from "./visual_attachment.ts";
import {
  PDFiumLibrary,
  type PDFiumPage,
  type PDFiumPageRender,
} from "@hyzyla/pdfium/inline";
import { OfficeParser } from "officeparser/slim";
import { Ream } from "reamkit";
import jpeg from "jpeg-js";
import type { DocumentRequest, DocumentResult } from "./document_processing.ts";

function renderPage(
  page: PDFiumPage,
  thumbnail: boolean,
): Promise<PDFiumPageRender> {
  return new Promise((resolve) => {
    const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
    if (!(w > 0 && h > 0)) throw Error("Invalid page dimensions");
    const scale = thumbnail
      ? Math.min(244 / Math.min(w, h), 1600 / Math.max(w, h))
      : 1440 / Math.max(w, h);
    resolve(page.render({ scale, colorSpace: "RGBA" }));
  });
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

function worksheetExcerpt(
  workbook: NonNullable<ReturnType<typeof Ream.parse>["sheet"]>,
  request: DocumentRequest,
): string {
  const sheet = request.sheet
    ? workbook.sheets.find((s) => s.name === request.sheet)
    : workbook.sheets[0];
  if (!sheet) throw Error("Worksheet not found");
  const cells = sheet.grid.cells;
  const cellValue = (cell: typeof cells[number]) =>
    cell.type === "s"
      ? workbook.sharedStrings[Number(cell.rawValue)] ?? ""
      : cell.inlineText ?? cell.rawValue;
  const headerRow = cells.reduce((n, cell) => Math.min(n, cell.row), Infinity);
  const column = request.column
    ? cells.find((cell) =>
      cell.row === headerRow && cellValue(cell) === request.column
    )?.column
    : undefined;
  if (request.column && column === undefined) throw Error("Column not found");
  const first = headerRow + (request.start ?? 1),
    end = first + (request.count ?? 100);
  const rows = new Map<number, string[]>();
  for (const cell of cells) {
    if (
      (cell.row === headerRow || cell.row >= first && cell.row < end) &&
      (column === undefined || column === cell.column)
    ) {
      const row = rows.get(cell.row) ?? [];
      row.push(cellValue(cell));
      rows.set(cell.row, row);
    }
  }
  return [
    sheet.name,
    ...[...rows].map(([i, row]) =>
      "Row " + (i + 1) + ": " + JSON.stringify(row)
    ),
  ].join("\n").slice(0, request.textLimit);
}

async function processDocument(
  request: DocumentRequest,
): Promise<DocumentResult> {
  const result: DocumentResult = { reading: { status: "read", pages: [] } };
  if (request.data.length > Math.ceil(10 * 1024 * 1024 / 3) * 4) {
    throw Error("Document exceeds upload limit.");
  }
  let data: Uint8Array = Uint8Array.fromBase64(request.data);
  checkDocumentArchive(data);
  const extension = request.name?.split(".").at(-1)?.toLowerCase();
  if (
    extension === "rtf" || extension === "odt" || extension === "ods" ||
    extension === "odp"
  ) {
    const ast = await OfficeParser.parseOffice(data, {
      fileType: extension,
      ocr: false,
      extractAttachments: true,
    });
    const converted = await ast.to(
      extension === "ods" ? "xlsx" : extension === "odp" ? "pptx" : "docx",
    );
    const value: unknown = converted.value;
    if (!(value instanceof Uint8Array)) {
      throw Error("Document conversion failed");
    }
    if (value.length > 32 * 1024 * 1024) {
      throw Error("Converted document exceeds limit");
    }
    data = value;
    checkDocumentArchive(data);
  }
  if (/\.(heic|heif|svg)$/i.test(request.name ?? "")) {
    const pixels = await visualAttachment(data, request);
    const bitmap = resizePixels(
      pixels,
      request.mode === "thumbnail" ? 244 : 1440,
      request.mode === "thumbnail",
    );
    if (request.mode === "thumbnail") {
      result.thumbnail = { side: bitmap.width, pixels: bitmap.data };
    } else {
      const jpegData = encodeImageBytes(jpeg.encode(bitmap, 82).data);
      if (jpegData.length <= request.imageLimit) {
        result.reading.pages.push({ number: 1, jpeg: jpegData });
      } else result.reading.status = "limited";
    }
    return result;
  }
  if (!new TextDecoder().decode(data.subarray(0, 1024)).includes("%PDF-")) {
    const office = Ream.parse(data);
    if (
      request.mode === "read" && request.page === undefined &&
      office.sheet?.sheets.some((sheet) =>
        sheet.grid.cells.some((cell) => cell.rawValue || cell.inlineText)
      )
    ) {
      if (request.sheet || request.start || request.count || request.column) {
        result.excerpt = worksheetExcerpt(office.sheet, request);
        return result;
      }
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
      if (request.page && request.page > pdf.getPageCount()) {
        throw Error("Page exceeds document length");
      }
      const last = request.page ?? pdf.getPageCount();
      let checkpoint = 0;
      for (let i = (request.page ?? 1) - 1; i < last; i++) {
        if (
          request.mode === "read" &&
          (i >= 256 && !request.page ||
            text.length >= request.textLimit && text.length > 0)
        ) {
          result.reading.status = "limited";
          break;
        }
        if (
          request.mode === "read" && (text || result.reading.pages.length) &&
          performance.now() >= checkpoint
        ) {
          self.postMessage({
            partial: {
              ...result,
              excerpt: text.trim(),
              reading: { ...result.reading, status: "limited" },
            },
          });
          checkpoint = performance.now() + 750;
        }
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
          }
          const overlay = words.length > 0 && words.length < 256 &&
            (page.getObjectCount() > 2048 ||
              Array.from(page.objects()).some((object) =>
                object.type === "image" || object.type === "form"
              ));
          if (!words || overlay || request.visual) {
            if (result.reading.pages.length < 8 && imageBudget > 0) {
              const image = encodeImageBytes(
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
        } catch (error) {
          if (!text && !result.reading.pages.length) throw error;
          result.reading.status = "limited";
          break;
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
