import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  droppedChatReferences,
  resolveCliChatContent,
} from "../../../src/channels/cli/chat_files.ts";

Deno.test("CLI attaches explicit paths and shell-quoted terminal drops", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const report = join(dir, "field notes.txt");
    const sample = join(dir, "sample.constructor");
    await Deno.writeTextFile(report, "Blue heron count: 19");
    await Deno.writeFile(sample, new Uint8Array([0, 255, 129]));
    const attachment = {
      type: "file",
      name: "field notes.txt",
      data: btoa("Blue heron count: 19"),
    };
    assertEquals(await resolveCliChatContent(`@"${report}" Count the birds.`), [
      attachment,
      { type: "text", text: "Count the birds." },
    ]);
    assertEquals(await resolveCliChatContent(`'${report}' '${sample}'`), [
      attachment,
      { type: "file", name: "sample.constructor", data: "AP+B" },
    ]);
    assertEquals(await resolveCliChatContent(`'${report}'`), [attachment]);
    const references = await droppedChatReferences(`'${report}' '${sample}'`);
    assert(references);
    const attached = await resolveCliChatContent("Compare " + references);
    assert(Array.isArray(attached));
    assertEquals(attached.length, 3);
    assertEquals(
      await resolveCliChatContent("Notify @teammate"),
      "Notify @teammate",
    );
    await assertRejects(
      () => resolveCliChatContent(`@"${dir}/unavailable.txt"`),
      Error,
      "Could not read",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
