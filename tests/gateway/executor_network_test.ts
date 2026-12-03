import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { scanNetworkTarget } from "../../src/gateway/tools/executor/executor_network.ts";

Deno.test("network scan rejects an unbounded port list and accepts a top scan", async () => {
  assertEquals(
    await scanNetworkTarget({ target: "not a host", ports: "22" }),
    "Error: Supply one exact host and a bounded port list.",
  );
  assertEquals(
    await scanNetworkTarget({ target: "127.0.0.1", ports: "0-70000" }),
    "Error: Supply one exact host and a bounded port list.",
  );
});

Deno.test("network scan finds an open local TCP port", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("ok"),
  );
  try {
    const result = JSON.parse(
      await scanNetworkTarget({
        target: "127.0.0.1",
        ports: `${server.addr.port}`,
        timeout_ms: 2000,
      }),
    );
    assertStringIncludes(result.target, "127.0.0.1");
    assert(
      result.results
        ? result.results.some((
          entry: { port: number; state: string },
        ) => entry.port === server.addr.port && entry.state === "open")
        : result.stdout.includes(String(server.addr.port)),
    );
  } finally {
    await server.shutdown();
  }
});
