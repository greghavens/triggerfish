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
