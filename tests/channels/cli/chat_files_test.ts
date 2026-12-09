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
      type: "file" as const,
      origin: await Deno.realPath(report),
      name: "field notes.txt",
      data: btoa("Blue heron count: 19"),
    };
    assertEquals(await resolveCliChatContent(`@"${report}" Count the birds.`), [
      attachment,
      { type: "text", text: "Count the birds." },
    ]);
    assertEquals(await resolveCliChatContent(`'${report}' '${sample}'`), [
      attachment,
      { type: "file", origin: await Deno.realPath(sample), name: "sample.constructor", data: "AP+B" },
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
    assertEquals(await resolveCliChatContent("Install @scope/package for @some.body"), "Install @scope/package for @some.body");
    await assertRejects(
      () => resolveCliChatContent(`@"${dir}/unavailable.txt"`),
      Error,
      "Could not read",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI restores its editor after a clipboard approval reply is lost", async () => {
  const {routeInputKeypress} = await import("../../../src/channels/cli/chat_keypress.ts");
  const {createLineEditor} = await import("../../../src/cli/terminal/terminal.ts");
  const rs = {editor:createLineEditor().insert("original"),isPasting:true,pasteBuffer:"unapproved"} as Parameters<typeof routeInputKeypress>[1];
  const ws = Object.assign(new EventTarget(), {readyState:WebSocket.OPEN, send() {}});
  const deps = {ws,state:{},screen:{redrawInput() {},writeOutput() {}}} as unknown as Parameters<typeof routeInputKeypress>[2];
  const timers = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 125_000) { expire = fn; return 0; }
    return timers(fn, ms, ...args);
  }) as typeof timers;
  try {
    await routeInputKeypress({key:"paste_end",char:null},rs,deps,{} as Parameters<typeof routeInputKeypress>[3]);
    assert(deps.state.clipboardRequest && expire);
    assertEquals(rs.editor.text,"");
    expire();
    assertEquals(rs.editor.text,"original");
    assertEquals(deps.state.clipboardRequest,undefined);
  } finally {globalThis.setTimeout = timers;}
});
