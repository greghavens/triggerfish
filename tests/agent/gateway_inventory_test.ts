import { assertEquals, assertRejects } from "@std/assert";
import { listGatewayModels } from "../../src/agent/providers/gateway_inventory.ts";
import {
  MAX_INVENTORY_MODELS,
  readInventoryJson,
} from "../../src/agent/providers/inventory_json.ts";

Deno.test("provider discovery follows same-endpoint cursors, deduplicates, and bounds results", async () => {
  const original = globalThis.fetch;
  const signal = new AbortController().signal;
  const url = new URL("https://inventory.example.test/v1/models");
  try {
    for (const format of ["google", "anthropic"] as const) {
      let pages = 0;
      globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        const next = pages++ > 0;
        const cursor = format === "google" ? "pageToken" : "after_id";
        assertEquals(
          new URL(request.url).searchParams.get(cursor),
          next ? "token" : null,
        );
        assertEquals(new URL(request.url).origin, url.origin);
        assertEquals(request.redirect, "error");
        const entries = next ? ["first", "second"] : ["first"];
        return Promise.resolve(Response.json(
          format === "google"
            ? {
              models: entries.map((id) => ({
                name: "models/" + id,
                supportedGenerationMethods: ["generateContent"],
              })),
              nextPageToken: next ? undefined : "token",
            }
            : {
              data: entries.map((id) => ({ id })),
              has_more: !next,
              last_id: "token",
            },
        ));
      };
      const models = await listGatewayModels(url, "fixture", signal, format);
      assertEquals(models.map(({ id }) => id), ["first", "second"]);
      assertEquals(pages, 2);
    }
    globalThis.fetch = () =>
      Promise.resolve(Response.json({
        data: Array.from(
          { length: MAX_INVENTORY_MODELS + 5 },
          (_, i) => ({ id: String(i) }),
        ),
      }));
    assertEquals(
      (await listGatewayModels(url, undefined, signal)).length,
      MAX_INVENTORY_MODELS,
    );
    globalThis.fetch = () =>
      Promise.resolve(
        Response.json({ data: [], has_more: true, last_id: "repeated" }),
      );
    await assertRejects(
      () => listGatewayModels(url, undefined, signal, "anthropic"),
      Error,
      "cursor",
    );
    await assertRejects(
      () => readInventoryJson(new Response(new Uint8Array(1024)), 512),
      Error,
      "limit",
    );
    await assertRejects(
      () =>
        readInventoryJson(
          new Response("[]", { headers: { "content-length": "1024" } }),
          512,
        ),
      Error,
      "limit",
    );
  } finally {
    globalThis.fetch = original;
  }
});
