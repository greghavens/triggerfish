/**
 * Reads selected archive members and structured data from chat attachments.
 *
 * @module
 */

import { parse } from "@std/csv/parse";
import pngjs from "pngjs";
import jpeg from "jpeg-js";
import { isGeneratedImage } from "./generated_image.ts";
import { inflateSync } from "node:zlib";
import { Buffer } from "node:buffer";
// @deno-types="npm:@types/yauzl@3.4.0"
import { fromBufferPromise } from "yauzl";
import type { FileContentBlock } from "./content.ts";
import { type DocumentResult, previewableDocument } from "./document_processing.ts";
import { skillZipChecksum } from "../../tools/skills/skill_zip.ts";

export interface AttachmentQuery { page?:number; start?:number; count?:number; column?:string; member?:string; sheet?:string; visual?:boolean }

/** A selector error with a message safe to return to the caller. */
export class AttachmentSelectionError extends Error {}

/** ZIP containers may use application-specific filename extensions. */
export function isZipAttachment(file: FileContentBlock): boolean {
  if (/\.zip$/i.test(file.name)) return true;
  if (!file.data.startsWith("UEs") || previewableDocument(file)) return false;
  const header = Buffer.from(file.data.slice(0, 8), "base64");
  if (header.length < 4) return false;
  const signature = header.readUInt32LE(0);
  return signature === 0x04034b50 || signature === 0x06054b50;
}

export function safeMember(name:string) {
  return name.length <=1024 && !/[\\:\p{Cc}]/u.test(name) && name.split("/").every(part=>part && part!=="." && part!=="..");
}
export async function zipContents(file:FileContentBlock,member?:string) {
  const archive=await fromBufferPromise(Buffer.from(file.data,"base64"));
  try {
    if(archive.entryCount>2000) throw Error("Archive exceeds the 2,000-entry limit.");
    const names=new Set<string>();
    let selected:FileContentBlock|undefined;
    for await(const item of archive.eachEntry()){
      const name=item.fileName;
      if(name.endsWith("/"))continue;
      const kind=item.externalFileAttributes>>>16 & 0o170000;
      if(!safeMember(name)||names.has(name)||kind!==0 && kind!==0o100000) throw Error("Invalid archive member.");
      names.add(name);
      if(name!==member)continue;
      if(item.uncompressedSize>10*1024*1024 || item.generalPurposeBitFlag&1) throw Error("Archive member is too large or encrypted.");
      const stream=await archive.openReadStreamPromise(item); const chunks:Buffer[]=[];let length=0;
      for await(const chunk of stream){length+=chunk.length;if(length>item.uncompressedSize) throw Error("Invalid expanded size.");chunks.push(chunk);}
      const data=Buffer.concat(chunks,length);
      if(length!==item.uncompressedSize || skillZipChecksum(data)!==item.crc32)throw Error("Invalid archive checksum.");
      selected={type:"file",name:name.split("/").at(-1)!,data:data.toString("base64")};
    }
    if (member !== undefined && !selected) {
      throw new AttachmentSelectionError("Archive member not found. Read the attachment without a member to list its paths.");
    }
    return {names:[...names],selected};
  }finally{archive.close();}
}

function validNotebookImage(data: string, media_type: "image/png" | "image/jpeg"): boolean {
  if (!isGeneratedImage({data, media_type})) return false;
  try {
    const bytes = Buffer.from(data, "base64");
    if (media_type === "image/jpeg") {
      if (bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
      jpeg.decode(bytes, {maxResolutionInMP: 8, maxMemoryUsageInMB: 64, tolerantDecoding: false});
      return true;
    }
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width * height > 8_000_000 || bytes.readUInt32BE(8) !== 13 ||
        bytes.toString("ascii", 12, 16) !== "IHDR") return false;
    const chunks: Buffer[] = [];
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      const end = offset + 8 + length;
      if (end + 4 > bytes.length || bytes.readUInt32BE(end) !== skillZipChecksum(bytes.subarray(offset + 4, end))) return false;
      const name = bytes.toString("ascii", offset + 4, offset + 8);
      if (name === "IDAT") chunks.push(bytes.subarray(offset + 8, end));
      if (name === "IEND") {
        if (length || end + 4 !== bytes.length || !chunks.length) return false;
        inflateSync(Buffer.concat(chunks), {maxOutputLength: 64 * 1024 * 1024});
        const { PNG } = pngjs;
        PNG.sync.read(bytes);
        return true;
      }
      offset = end + 4;
    }
  } catch { /* Ignore invalid and oversized raster output. */ }
  return false;
}
export async function structuredAttachment(file:FileContentBlock,limit:number,imageBudget:number,query:AttachmentQuery={}):Promise<DocumentResult|undefined>{
  const ext=file.name.split(".").pop()?.toLowerCase();
  const archive = isZipAttachment(file);
  if(!archive && !["csv","tsv","ipynb"].includes(ext??""))return;
  const result:DocumentResult={reading:{status:"read",pages:[]}};
  let text="";
  const start=query.start??1;
  if(archive){
    const zip=await zipContents(file);
    text=zip.names.slice(start-1,query.count?start-1+query.count:undefined).join("\n");
  }else{
    const raw=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(file.data,"base64"));
    if(ext==="ipynb"){
      const notebook=JSON.parse(raw);
      if(!Array.isArray(notebook.cells))throw Error("Invalid notebook.");
      const lines=(v:unknown)=>typeof v==="string"?v:Array.isArray(v)?v.filter(x=>typeof x==="string").join(""):"";
      for(const [i,cell] of notebook.cells.entries()){
        if(i<start-1 || query.count && i>=start-1+query.count)continue;
        text+='[Cell '+(i+1)+' · '+cell.cell_type+']\n'+lines(cell.source)+'\n';
        for(const out of cell.outputs??[]){
          text+=lines(out.text??out.data?.["text/plain"]??out.traceback)+'\n';
          for(const mime of ["image/png","image/jpeg"] as const){
            const data=lines(out.data?.[mime]).replace(/\s/g,"");
            if(!data)continue;
            if(data.length<=imageBudget && result.reading.pages.length<8 && validNotebookImage(data,mime)){
              result.reading.pages.push({number:i+1,jpeg:data,mediaType:mime});imageBudget-=data.length;
            }else{result.reading.status="limited";result.reading.omittedPages=(result.reading.omittedPages??0)+1;}
            break;
          }
        }
      }
    }else{
      const rows=parse(raw,{separator:ext==="tsv"?"\t":","});
      const header=rows[0]??[];
      const index=query.column?header.indexOf(query.column):-1;
      if(query.column && index<0)throw Error("Column not found.");
      const display=(row:string[])=>JSON.stringify(index>=0?row[index]??"":row);
      text='Columns: '+display(header)+'\n'+rows.slice(start,query.count?start+query.count:undefined).map((r,i)=>'Row '+(start+i)+': '+display(r)).join("\n");
    }
  }
  result.excerpt=text.slice(0,limit);
  if(text.length>limit)result.reading.status="limited";
  return result;
}
