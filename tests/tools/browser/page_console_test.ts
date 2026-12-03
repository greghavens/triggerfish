import { assert, assertEquals, assertThrows } from "@std/assert";
import { EventEmitter } from "node:events";
import type { CDPSession } from "puppeteer-core";
import { observePageConsole } from "../../../src/tools/browser/tools/page_console.ts";

Deno.test("console requires both the restored realm and BFCache commit and forgets a crashed target", () => {
  const events = new EventEmitter();
  const console = observePageConsole(
    events as unknown as CDPSession,
    () => true,
  );
  const origin = "https://example.test",
    previous = origin + "/one",
    next = origin + "/two";
  function realm(id: number, frameId = "main") {
    events.emit("Runtime.executionContextCreated", {
      context: {
        id,
        origin,
        auxData: { frameId, type: "default", isDefault: true },
      },
    });
  }
  function log(id: number, message: string) {
    events.emit("Runtime.consoleAPICalled", {
      executionContextId: id,
      type: "log",
      args: [{ value: message }],
    });
  }
  function commit(url: string, type: string) {
    events.emit("Page.frameNavigated", {
      type,
      frame: { id: "main", url, securityOrigin: origin },
    });
  }
  commit(previous, "Navigation");
  realm(1);
  log(1, "departing");
  const departure = console.read(previous, "info");
  assert(departure.current());
  events.emit("Runtime.executionContextsCleared");
  realm(2);
  log(2, "before commit");
  assert(!departure.current());
  assertThrows(() => console.read(previous, "info"));
  assertThrows(() => console.read(next, "info"));
  commit(next, "BackForwardCacheRestore");
  realm(3, "child");
  log(3, "child text");
  log(2, "restored");
  const result = console.read(next, "info");
  assertEquals(JSON.parse(result.value).messages, [{
    level: "info",
    text: "restored",
  }]);
  events.emit("Inspector.targetCrashed");
  assert(!result.current());
  assertThrows(() => console.read(next, "info"));
});
