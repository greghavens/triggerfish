/**
 * Inspects the content of chat attachments.
 *
 * @module
 */

import type { ToolDefinition } from "../types/tool.ts";
import type { FileContentBlock, ImageContentBlock } from "./content.ts";
import { chatImageMediaType } from "./content.ts";
import { readDocument } from "./read_document.ts";
import { type AttachmentQuery, AttachmentSelectionError, isZipAttachment, zipContents } from "./structured_attachment.ts";
import { readableDocument } from "./chat_file_text.ts";

export const readAttachmentTool: ToolDefinition={
  name:"read_attachment", description:"Read an attached file from this chat by name. Use only the name to read the file or list archive members. Optionally select a numbered page, worksheet, data row range or column, notebook cells, or an exact archive member. Set visual=true to inspect diagrams.",
  parameters:{
    name:{type:"string",required:true,description:"Exact attached filename"},
    page:{type:"number",required:false,description:"1-based page or slide"},visual:{type:"boolean",required:false,description:"Inspect the rendered page even when it contains text"},
    start:{type:"number",required:false,description:"First data row, notebook cell, or audio transcript line (1-based)"},count:{type:"number",required:false,description:"Number of rows, cells, or audio transcript lines"},
    column:{type:"string",required:false,description:"Column header"},sheet:{type:"string",required:false,description:"Worksheet name"},member:{type:"string",required:false,description:"Exact ZIP member path"},question:{type:"string",required:false,description:"What to examine in the rendered page"}
  }
};

export async function inspectFile(file:FileContentBlock,args:Record<string,unknown>,describe:(image:ImageContentBlock,question:string)=>Promise<string|undefined>,signal?: AbortSignal) {
  const query:AttachmentQuery={};
  for (const key of ["page", "start", "count"] as const) {
    const value = args[key];
    if (value == null || value === 0) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new AttachmentSelectionError(`Use a positive whole number for ${key}, or omit it.`);
    }
    query[key] = value;
  }
  for (const key of ["column", "sheet", "member", "question"] as const) {
    if (args[key] != null && typeof args[key] !== "string") {
      throw new AttachmentSelectionError(`Use text for ${key}, or omit it.`);
    }
  }
  if (args.visual != null && typeof args.visual !== "boolean") {
    throw new AttachmentSelectionError("Use true or false for visual, or omit it.");
  }
  if(typeof args.column==="string" && args.column !== "")query.column=args.column;
  if(typeof args.sheet==="string" && args.sheet !== "")query.sheet=args.sheet;
  query.visual=args.visual===true;
  if(query.visual)query.page??=1;
  if(typeof args.member==="string" && args.member !== ""){
    if(!isZipAttachment(file))throw new AttachmentSelectionError("Choose an archive attachment to read a member.");
    const item=await zipContents(file,args.member);file=item.selected!;
  }
  const question=typeof args.question==="string" && args.question !== ""?args.question:"Describe the visible text, diagram, labels and relationships.";
  const mime=chatImageMediaType(file.name);
  if(mime)return await describe({type:"image",source:{type:"base64",media_type:mime,data:file.data}},question)??"Image delivery blocked by the current model policy.";
  if(!readableDocument(file)){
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
