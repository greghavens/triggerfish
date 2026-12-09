/// <reference lib="deno.worker" />
import { checkDocumentArchive } from "./document_archive.ts";
import {visualAttachment,resizePixels} from "./visual_attachment.ts";
import { PDFiumLibrary, type PDFiumPage } from "@hyzyla/pdfium/inline";
import {OfficeParser} from "officeparser/slim";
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
  if (request.data.length > Math.ceil(10 * 1024 * 1024 / 3) * 4) throw Error("Document exceeds upload limit.");
  let data: Uint8Array = Uint8Array.fromBase64(request.data);
  checkDocumentArchive(data);
  const extension=request.name?.split(".").at(-1)?.toLowerCase();
  if(extension==="rtf" || extension==="odt" || extension==="ods" || extension==="odp"){
    const ast=await OfficeParser.parseOffice(data,{fileType:extension,ocr:false,extractAttachments:true});
    const converted=await ast.to(extension==="ods"?"xlsx":extension==="odp"?"pptx":"docx");
    const value:unknown=converted.value; if(!(value instanceof Uint8Array))throw Error("Document conversion failed"); if (value.length > 32 * 1024 * 1024) throw Error("Converted document exceeds limit");
    data=value; checkDocumentArchive(data);
  }
  if(/\.(heic|heif|svg)$/i.test(request.name??"")){
    const pixels=await visualAttachment(data,request);
    const bitmap=resizePixels(pixels,request.mode==="thumbnail"?244:1440,request.mode==="thumbnail");
    if(request.mode==="thumbnail") result.thumbnail={side:bitmap.width,pixels:bitmap.data};
    else {const jpegData=base64(jpeg.encode(bitmap,82).data);if(jpegData.length<=request.imageLimit)result.reading.pages.push({number:1,jpeg:jpegData});else result.reading.status="limited";}
    return result;
  }
  if (!new TextDecoder().decode(data.subarray(0, 1024)).includes("%PDF-")) {
    const office = Ream.parse(data);
    if (
      request.mode === "read" && request.page===undefined &&
      office.sheet?.sheets.some((sheet) =>
        sheet.grid.cells.some((cell) => cell.rawValue || cell.inlineText)
      )
    ) {
      if(request.sheet || request.start || request.count || request.column){
        const sheet=request.sheet?office.sheet.sheets.find(s=>s.name===request.sheet):office.sheet.sheets[0];
        if(!sheet)throw Error("Worksheet not found");
        const cells=sheet.grid.cells;
        const value=(c:typeof cells[number])=>c.type==="s"?office.sheet!.sharedStrings[Number(c.rawValue)]??"":c.inlineText??c.rawValue;
        const headerRow=cells.reduce((n,c)=>Math.min(n,c.row),Infinity);
        const column=request.column?cells.find(c=>c.row===headerRow && value(c)===request.column)?.column:undefined;
        if(request.column && column===undefined)throw Error("Column not found");
        const first=headerRow+(request.start??1),end=first+(request.count??100);
        const rows=new Map<number,string[]>();
        for(const c of cells)if((c.row===headerRow || c.row>=first && c.row<end) && (column===undefined || column===c.column)){
          const row=rows.get(c.row)??[];row.push(value(c));rows.set(c.row,row);
        }
        result.excerpt=[sheet.name,...[...rows].map(([i,row])=>"Row "+(i+1)+": "+JSON.stringify(row))].join("\n").slice(0,request.textLimit);return result;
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
      if(request.page && request.page>pdf.getPageCount()) throw Error("Page exceeds document length");
      const last = request.page ?? pdf.getPageCount();
      let checkpoint = 0;
      for (let i = (request.page??1)-1; i < last; i++) {
        if (request.mode === "read" && (i >= 256 && !request.page || text.length >= request.textLimit && text.length > 0)) {
          result.reading.status = "limited";
          break;
        }
        if (request.mode === "read" && (text || result.reading.pages.length) && performance.now() >= checkpoint) {
          self.postMessage({partial: {...result, excerpt: text.trim(), reading: {...result.reading, status: "limited"}}});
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
            (page.getObjectCount() > 2048 || Array.from(page.objects()).some(object => object.type === "image" || object.type === "form"));
          if (!words || overlay || request.visual) {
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
