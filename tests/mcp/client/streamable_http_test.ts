import { assert, assertEquals, assertRejects } from "@std/assert";
import { createMcpClient } from "../../../src/mcp/client/protocol.ts";
import { StreamableHttpTransport } from "../../../src/mcp/client/streamable_http.ts";

Deno.test("Streamable HTTP keeps connector credentials on the exact path and negotiates a session", async () => {
  const originalFetch = globalThis.fetch;
  const received: string[] = [];
  let redirect = false;
  globalThis.fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    assertEquals(headers.get("authorization"), "Bearer fixture-token");
    const request = JSON.parse(String(init?.body));
    received.push(request.method);
    if (request.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          capabilities: { tools: {} },
          serverInfo: { name: "Fixture", version: "1" },
          protocolVersion: "2025-03-26",
        },
      }, { headers: { "mcp-session-id": "fixture-session" } });
    }
    assertEquals(headers.get("mcp-session-id"), "fixture-session");
    assertEquals(headers.get("mcp-protocol-version"), "2025-03-26");
    if (redirect) {
      return new Response(null, {
        status: 307,
        headers: { location: "/untrusted" },
      });
    }
    if (request.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    const output = JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: { tools: [{ name: "fixture" }] },
    });
    await Promise.resolve();
    return new Response("event: message\r\ndata: " + output + "\r\n\r\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    const transport = new StreamableHttpTransport(
      new URL("https://fixture.example/mcp"),
      () => Promise.resolve({ ok: true, value: undefined }),
      1000,
      () => Promise.resolve("fixture-token"),
      () => Promise.resolve({ ok: true, value: "93.184.216.34" }),
    );
    const client = createMcpClient(transport, 1000, undefined, "2025-06-18");
    assertEquals((await client.initialize()).protocolVersion, "2025-03-26");
    assertEquals((await client.listTools())[0].name, "fixture");
    redirect = true;
    await assertRejects(
      () => client.listTools(),
      Error,
      "HTTP request blocked",
    );
    assert(received.length === 4);
    await transport.disconnect();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
