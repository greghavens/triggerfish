import { assertEquals, assertThrows } from "@std/assert";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import {
  createTidepoolManagementHandler,
} from "../../src/gateway/startup/services/tidepool_management.ts";
import { stageTidepoolProposal } from "../../src/gateway/startup/services/tidepool_proposal_store.ts";

Deno.test("Tidepool management checks owner socket, confines actions, and projects connector configuration", async () => {
  const events: unknown[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (event: string) => events.push(JSON.parse(event)),
    addEventListener() {},
    removeEventListener() {},
  } as unknown as WebSocket;
  const route = createTidepoolManagementHandler(
    (call) => {
      assertEquals(call.name, "mcp_manage");
      return Promise.resolve({
        servers: [{
          id: "fixture",
          enabled: false,
          command: "node",
          url: "https://example.test/private",
          args: ["private-argument"],
          classification: "INTERNAL",
        }],
      });
    },
  );
  const message = {
    topic: "management",
    type: "management_call",
    requestId: "1",
    panel: "connectors",
    args: { action: "list" },
  };
  await withChatSocket({}, false, () => true, () => route(message, socket));
  assertEquals(events, []);
  await withChatSocket(
    {},
    true,
    () => true,
    () =>
      route({ ...message, args: { action: "list", arbitrary: true } }, socket),
  );
  await withChatSocket({}, true, () => true, () => route(message, socket));
  assertEquals(events, [
    {
      topic: "management",
      type: "management_result",
      requestId: "1",
      panel: "connectors",
      error: "Invalid management action.",
    },
    {
      topic: "management",
      type: "management_result",
      requestId: "1",
      panel: "connectors",
      result: {
        servers: [{
          id: "fixture",
          classification: "INTERNAL",
          enabled: false,
        }],
      },
    },
  ]);
});

Deno.test("Tidepool proposal editor requires an exact old draft before overwriting", async () => {
  const base = await Deno.makeTempDir();
  try {
    const put = (source: string, expected?: string) =>
      stageTidepoolProposal(
        base,
        "custom-tool-proposals",
        "custom_demo.json",
        source,
        expected,
        () => true,
      );
    const path = `${base}/custom-tool-proposals/custom_demo.json`;
    const first = put("initial");
    assertEquals(put("initial"), first);
    assertThrows(() => put("different"), Error, "saved proposal changed");
    assertEquals(Deno.readTextFileSync(path), "initial");
    put("changed", first);
    assertThrows(() => put("stale", first), Error, "saved proposal changed");
    assertEquals(Deno.readTextFileSync(path), "changed");
    assertEquals((Deno.statSync(path).mode ?? 0) & 0o777, 0o600);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});
