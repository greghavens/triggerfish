/**
 * Inspects the content of chat attachments.
 *
 * @module
 */

import type { ToolDefinition } from "../types/tool.ts";
import type { FileContentBlock, ImageContentBlock } from "./content.ts";
import { chatImageMediaType } from "./content.ts";
import { readDocument } from "./read_document.ts";
import { zipContents,type AttachmentQuery } from "./structured_attachment.ts";

export const readAttachmentTool: ToolDefinition={
  name:"read_attachment", description:"Read an attached file from this chat by name. For PDF or slides select a numbered page and set visual=true to inspect diagrams. Select a worksheet, data row range or column, notebook cells, or a ZIP member by its full archive path.",
  parameters:{
    name:{type:"string",required:true,description:"Exact attached filename"},
    page:{type:"number",description:"1-based page or slide"},visual:{type:"boolean",description:"Inspect the rendered page even when it contains text"},
    start:{type:"number",description:"First data row, notebook cell, or audio transcript line (1-based)"},count:{type:"number",description:"Number of rows, cells, or audio transcript lines"},
    column:{type:"string",description:"Column header"},sheet:{type:"string",description:"Worksheet name"},member:{type:"string",description:"Exact ZIP member path"},question:{type:"string",description:"What to examine in the rendered page"}
  }
};

export async function inspectFile(file:FileContentBlock,args:Record<string,unknown>,describe:(image:ImageContentBlock,question:string)=>Promise<string|undefined>,signal?: AbortSignal) {
  const query:AttachmentQuery={};
  for(const key of ["page","start","count"] as const) if(args[key]!==undefined){
    if(typeof args[key]!=="number" || !Number.isSafeInteger(args[key]) || args[key]<1) throw Error("Use positive whole page and row numbers.");
    query[key]=args[key];
  }
  if(typeof args.column==="string")query.column=args.column;
  if(typeof args.sheet==="string")query.sheet=args.sheet;
  query.visual=args.visual===true;
  if(query.visual)query.page??=1;
  if(typeof args.member==="string"){
    if(!/\.zip$/i.test(file.name))throw Error("Choose a ZIP attachment.");
    const item=await zipContents(file,args.member);file=item.selected!;
  }
  const question=typeof args.question==="string"?args.question:"Describe the visible text, diagram, labels and relationships.";
  const mime=chatImageMediaType(file.name);
  if(mime)return await describe({type:"image",source:{type:"base64",media_type:mime,data:file.data}},question)??"Image delivery blocked by the current model policy.";
  if(!/\.(pdf|docx?|pptx?|xlsx?|ods|odp|odt|rtf|zip|csv|tsv|ipynb|heic|heif|svg|mp3|wav|m4a)$/i.test(file.name)){
    return new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.fromBase64(file.data)).slice(0,24000);
  }
  const result=await readDocument(file,24000,4*1024*1024,query,signal);
  const parts=[result.excerpt??""];
  for(const page of result.reading.pages){
    parts.push(await describe({type:"image",source:{type:"base64",media_type:page.mediaType??"image/jpeg",data:page.jpeg}},question)??"Image delivery blocked by the current model policy.");
  }
  if(result.reading.status!=="read")parts.push("Document reading: "+result.reading.status);
  return parts.join("\n");
}
