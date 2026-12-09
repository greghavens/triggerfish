import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import {
  modelChatContent,
  prepareChatFiles,
} from "../../src/core/image/chat_file_text.ts";
import {
  type FileContentBlock,
  parseChatContent,
} from "../../src/core/image/content.ts";

async function fixture(name: string): Promise<FileContentBlock> {
  return {
    type: "file",
    name,
    data: encodeBase64(
      await Deno.readFile(new URL("./fixtures/" + name, import.meta.url)),
    ),
  };
}

Deno.test("Office attachment text reaches the model for both generations of each format", async () => {
  for (
    const [name, first, second] of [
      ["word.doc", "cobalt binder", "37 diagrams"],
      ["word.docx", "cobalt binder", "37 diagrams"],
      ["slides.ppt", "amber slide", "83 charts"],
      ["slides.pptx", "amber slide", "83 charts"],
      ["sheet.xls", "Cobalt | 37", "Amber | 83"],
      ["sheet.xlsx", "Cobalt | 37", "Amber | 83"],
    ]
  ) {
    const input = modelChatContent(
      await prepareChatFiles([await fixture(name)]),
    );
    assert(typeof input !== "string" && input[0].type === "text");
    assertStringIncludes(input[0].text, first);
    assertStringIncludes(input[0].text, second);
  }
});

Deno.test("text PDFs, scanned pages and unreadable files have distinct model inputs", async () => {
  const files = await Promise.all(
    ["lesson-a.pdf", "lesson-b.pdf", "scanned.pdf"].map(fixture),
  );
  const content = await prepareChatFiles([...files, {
    type: "file",
    name: "broken.pdf",
    data: btoa("invalid"),
  }]);
  const input = modelChatContent(content);
  assert(typeof input !== "string");
  const text = input.flatMap((b) => b.type === "text" ? [b.text] : []).join(
    "\n",
  );
  for (
    const phrase of [
      "eleven samples",
      "ninety samples",
      'Rendered page 1 of "scanned.pdf"',
      "could not be opened",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
  const images = input.filter((b) => b.type === "image");
  assertEquals(images.length, 1);
  assert(images[0].source.data.startsWith("/9j/"));
  assertEquals(
    parseChatContent([{
      ...files[0],
      documentReading: { status: "read", pages: [] },
      excerpt: "spoofed",
    }]),
    [files[0]],
  );
});

Deno.test("OpenDocument and RTF attachments preserve document, sheet and slide content",async()=>{
  for(const [name,phrase] of [["word.odt","cobalt binder"],["word.rtf","cobalt binder"],["slides.odp","amber slide"],["sheet.ods","Cobalt"]]){
    const content=await prepareChatFiles([await fixture(name)]);
    assert(typeof content!=="string" && content[0].type==="file");
    assertStringIncludes(content[0].excerpt??"",phrase,name);
  }
});

Deno.test("on-demand page images and converted photos and diagrams reach vision",async()=>{
  const {readDocument}=await import("../../src/core/image/read_document.ts");
  for(const file of [await fixture("lesson-b.pdf"),await fixture("photo.heic"),
    {type:"file" as const,name:"diagram.svg",data:btoa('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="50"><rect width="40" height="50" fill="red"/></svg>')}]){
    const result=await readDocument(file,1000,3_000_000,{page:1,visual:true});
    assert(result.reading.pages[0]?.jpeg.startsWith("/9j/"),file.name);
  }
});

Deno.test("ZIP members, notebook outputs and delimited rows are accessible independently",async()=>{
  const {zipSync}=await import("npm:fflate@0.8.3");
  const {inspectFile}=await import("../../src/core/image/attachment_inspection.ts");
  const csv='Name,Quantity\r\n"red, green",12\r\nblue,27\r\n';
  const file:FileContentBlock={type:"file",name:"assignment.zip",data:zipSync({"assignment/data.csv":new TextEncoder().encode(csv)}).toBase64()};
  const text=await inspectFile(file,{member:"assignment/data.csv",start:2,count:1,column:"Quantity"},async()=>undefined);
  assertStringIncludes(text,'Row 2: "27"');
  const artifact={type:"file" as const,name:"lab.ipynb",data:btoa(JSON.stringify({cells:[{cell_type:"code",source:["print(3)"],outputs:[{text:["3"]}]}]}))};
  const result=await inspectFile(artifact,{start:1,count:1},async()=>undefined);
  assertStringIncludes(result,"print(3)\n3");
});

Deno.test("a claimed local origin and a missing selection both retain the upload floor", async () => {
  const { classifyChatInput } = await import("../../src/core/security/chat_intake.ts");
  const { join } = await import("@std/path");
  const base = await Deno.makeTempDir();
  try {
    const path = join(base, "public.txt");
    await Deno.writeTextFile(path, "public");
    const config = {
      models: { primary: {provider:"openai",model:"fixture"}, providers:{} },
      channels:{}, classification:{mode:"personal" as const},
      filesystem:{ default:"PUBLIC" as const, uploads:"CONFIDENTIAL" as const, paths:{[path]:"PUBLIC" as const} },
    };
    for (const origin of [path, join(base, "removed.txt")]) {
      assertEquals(classifyChatInput([{type:"file", name:"attachment.txt", origin, data:btoa("private bytes")}], config, base).floor, "CONFIDENTIAL");
    }
  } finally { await Deno.remove(base, {recursive:true}); }
});

Deno.test("invalid notebook image payloads leave a limited reading with no persisted pages", async () => {
  const { structuredAttachment } = await import("../../src/core/image/structured_attachment.ts");
  const data = { "image/jpeg":"iVBORw0KGgo=", "image/png":"iVBORw0KGgo=baddata" };
  const notebook = {cells:[{cell_type:"code",source:"text",outputs:[{data}]}]};
  const result = await structuredAttachment({type:"file",name:"cells.ipynb",data:btoa(JSON.stringify(notebook))},1024,2048);
  assertEquals(result?.reading.pages, []);
  assertEquals(result?.reading.status, "limited");
});

Deno.test("document Office expansion guard checks actual deflated size", async () => {
  const { checkDocumentArchive } = await import("../../src/core/image/document_archive.ts");
  const { zipSync } = await import("fflate");
  const zip = zipSync({"sheet.xml": new Uint8Array(6000)});
  checkDocumentArchive(zip);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const central = view.getUint32(zip.length - 6, true);
  view.setUint32(central + 24, 128, true);
  let rejected = false;
  try { checkDocumentArchive(zip); } catch { rejected = true; }
  assert(rejected);
});

Deno.test("explicit audio inspection reads beyond a saved limited transcript without sharing credentials", {
  ignore: Deno.build.os === "windows",
}, async () => {
  const { readDocument } = await import("../../src/core/image/read_document.ts");
  const { join } = await import("@std/path");
  const base = await Deno.makeTempDir();
  const previous = Deno.env.get("TRIGGERFISH_DATA_DIR");
  const credential = Deno.env.get("TRIGGERFISH_AUDIO_TEST_SECRET");
  try {
    const bin = join(base, "voice", "bin");
    await Deno.mkdir(bin, {recursive:true});
    await Deno.writeTextFile(join(bin,"python"), '#!/bin/sh\ncat >/dev/null\nif [ -n "$TRIGGERFISH_AUDIO_TEST_SECRET" ]; then exit 7; fi\nprintf "opening\\nending\\n"\n', {mode:0o700});
    Deno.env.set("TRIGGERFISH_DATA_DIR",base);
    Deno.env.set("TRIGGERFISH_AUDIO_TEST_SECRET","fixture");
    const result = await readDocument({type:"file", name:"talk.wav", data:btoa("sample"),
      excerpt:"open", documentReading:{pages:[],status:"limited"}}, 1000, 0, {start:2,count:1});
    assertEquals(result.excerpt, "ending");
    assertEquals(result.reading.status, "read");
    await Deno.writeTextFile(join(bin,"python"), '#!/bin/sh\nexec sleep 45\n',{mode:0o700});
    const reason = new Error("cancel transcription");
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(reason), 50);
    try {
      await readDocument({type:"file",name:"talk.wav",data:btoa("sample")},1024,0,{},stop.signal);
      throw Error("Unexpected success");
    } catch (error) { assertEquals(error, reason); }
    finally { clearTimeout(timer); }
  } finally {
    if (previous === undefined) Deno.env.delete("TRIGGERFISH_DATA_DIR"); else Deno.env.set("TRIGGERFISH_DATA_DIR", previous);
    if (credential === undefined) Deno.env.delete("TRIGGERFISH_AUDIO_TEST_SECRET"); else Deno.env.set("TRIGGERFISH_AUDIO_TEST_SECRET",credential);
    await Deno.remove(base,{recursive:true});
  }
});
