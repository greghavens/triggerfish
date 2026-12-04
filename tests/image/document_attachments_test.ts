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
