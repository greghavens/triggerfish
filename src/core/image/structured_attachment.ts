import { parse } from "jsr:@std/csv@1/parse";
import { Buffer } from "node:buffer";
// @deno-types="npm:@types/yauzl@3.4.0"
import { fromBufferPromise } from "yauzl";
import type { FileContentBlock } from "./content.ts";
import type { DocumentResult } from "./document_processing.ts";
import { skillZipChecksum } from "../../tools/skills/skill_zip.ts";

export interface AttachmentQuery { page?:number; start?:number; count?:number; column?:string; member?:string; sheet?:string; visual?:boolean }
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
    if(member && !selected)throw Error("Archive member not found.");
    return {names:[...names],selected};
  }finally{archive.close();}
}

export async function structuredAttachment(file:FileContentBlock,limit:number,imageBudget:number,query:AttachmentQuery={}):Promise<DocumentResult|undefined>{
  const ext=file.name.split(".").pop()?.toLowerCase();
  if(!["zip","csv","tsv","ipynb"].includes(ext??""))return;
  const result:DocumentResult={reading:{status:"read",pages:[]}};
  let text="";
  const start=query.start??1;
  if(ext==="zip"){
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
            if(data.length<=imageBudget && result.reading.pages.length<8 && /^(?:iVBORw0KGgo|\/9j\/)/.test(data)){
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
