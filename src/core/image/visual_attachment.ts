/**
 * Prepares visual previews for document attachments.
 *
 * @module
 */

import heif from "libheif-js/wasm-bundle";
import { Resvg, initWasm } from "@resvg/resvg-wasm";
import type { DocumentRequest } from "./document_processing.ts";

export interface Pixels {width:number;height:number;data:Uint8Array|Uint8ClampedArray}

export async function visualAttachment(data:Uint8Array,request:DocumentRequest):Promise<Pixels> {
  if(request.name?.toLowerCase().endsWith(".svg")){
    if(!request.svgWasm) throw Error("SVG renderer unavailable");
    await initWasm(request.svgWasm as Uint8Array<ArrayBuffer>);
    const options={font:{fontBuffers:request.font?[request.font]:[],defaultFontFamily:"Liberation Sans"},background:"white"};
    const original=new Resvg(data,options);
    const {width,height}=original; original.free();
    if(!(width>0 && height>0)) throw Error("Invalid SVG dimensions");
    const render=new Resvg(data,{...options,fitTo:{mode:width>=height?"width":"height",value:1440}});
    const image=render.render();
    try{return {width:image.width,height:image.height,data:image.pixels.slice()};}
    finally{image.free();render.free();}
  }
  const lib=await heif;
  const decoder=new lib.HeifDecoder();
  const images=decoder.decode(data);
  try {
    const image=images[0],width=image?.get_width(),height=image?.get_height();
    if(!(width>0 && height>0) || width*height>48_000_000)throw Error("Invalid HEIF dimensions");
    const bitmap={width,height,data:new Uint8ClampedArray(width*height*4)};
    return await new Promise<Pixels>((resolve,reject)=>image.display(bitmap,(value:Pixels|null)=>value?resolve(value):reject(Error("HEIF decoding failed"))));
  }finally{for(const image of images)image.free();}
}

export function resizePixels(source:Pixels, side:number, square:boolean) {
  const w=square?Math.min(source.width,source.height):source.width;
  const h=square?w:source.height;
  const scale=Math.min(1,side/Math.max(w,h));
  const width=Math.max(1,Math.round(w*scale)),height=Math.max(1,Math.round(h*scale));
  const data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++){
    const row=Math.floor((source.height-h)/2+y/height*h)*source.width;
    for(let x=0;x<width;x++){
      const i=(row+Math.floor((source.width-w)/2+x/width*w))*4;
      data.set(source.data.subarray(i,i+4),(y*width+x)*4);
    }
  }
  return {width,height,data};
}
