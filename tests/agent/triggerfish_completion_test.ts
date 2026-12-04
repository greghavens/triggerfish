import { assertEquals, assertRejects } from "@std/assert";
import { withRetry } from "../../src/agent/providers/retry.ts";
import { createTriggerfishProvider } from "../../src/agent/providers/triggerfish.ts";

Deno.test("Chat titles share the chat budget and use a separate routing purpose", async () => {
  const originalFetch = globalThis.fetch;
  const provider = createTriggerfishProvider({ licenseKey: "fixture", maxTokens: 1024 });
  const requests: unknown[] = [];
  globalThis.fetch = (_url, init) => {
    const headers = new Headers(init?.headers);
    requests.push([
      headers.get("X-Session-Id"),
      headers.get("X-Triggerfish-Request-Purpose"),
      JSON.parse(String(init?.body)).max_tokens,
    ]);
    return Promise.resolve(Response.json({ choices: [{ message: { content: "Example" } }] }));
  };
  try {
    await provider.complete([], [], { sessionId: "owner" });
    await provider.complete([], [], { sessionId: "owner", requestPurpose: "chat-title" });
    assertEquals(requests, [["owner", null, 1024], ["owner", "chat-title", 128]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("Gateway completions preserve answer and tool deltas before the final usage event", async () => {
  const fetchBefore = globalThis.fetch;
  const frames = [
    { choices: [{ delta: { reasoning_content: "Think", content: "First " } }] },
    {
      choices: [{
        delta: {
          content: "answer.",
          tool_calls: [{ index: 0, id: "call-id" }],
        },
      }],
    },
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            function: { name: "lookup", arguments: '{"id":' },
          }],
        },
      }],
    },
    {
      choices: [{
        delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] },
        finish_reason: "tool_calls",
      }],
    },
    { choices: [], usage: { prompt_tokens: 25, completion_tokens: 7 } },
  ].map((frame) => "data: " + JSON.stringify(frame)).join("\n\n");
  let body = frames + "\n\ndata: [DONE]";
  let mime = "text/event-stream";
  globalThis.fetch = (_url, init) => {
    assertEquals(JSON.parse(String(init?.body)).stream, false);
    return Promise.resolve(
      new Response(body, { headers: { "content-type": mime } }),
    );
  };
  const provider = createTriggerfishProvider({ licenseKey: "fixture" });
  try {
    for (mime of ["text/event-stream", "text/plain"]) {
      const reply = await provider.complete([], [], {});
      assertEquals(reply, {
        content: "First answer.",
        reasoning: "Think",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "call-id",
          type: "function",
          function: { name: "lookup", arguments: '{"id":1}' },
        }],
        usage: { inputTokens: 25, outputTokens: 7 },
      });
    }
    body = frames;
    await assertRejects(() => provider.complete([], [], {}));
    mime = "application/json";
    body = JSON.stringify({
      choices: [{
        message: { content: "JSON answer." },
        finish_reason: "stop",
      }],
    });
    assertEquals((await provider.complete([], [], {})).content, "JSON answer.");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

Deno.test("Gateway calls use the configured retry budget and respect ARC retry delays", async () => {
  const originalFetch = globalThis.fetch;
  const provider = withRetry(createTriggerfishProvider({ licenseKey: "fixture" }), {
    maxRetries: 1, baseDelayMs: 1,
  });
  let attempts = 0;
  let limited = false;
  globalThis.fetch = () => {
    attempts++;
    return Promise.resolve(new Response(null, limited
      ? { status: 429, headers: { "Retry-After": "30" } }
      : { status: 503 }));
  };
  try {
    await assertRejects(() => provider.complete([], [], {}), Error, "(503)");
    assertEquals(attempts, 2);
    limited = true;
    await assertRejects(() => provider.complete([], [], {}), Error, "Retry after 30 seconds");
    assertEquals(attempts, 3);
    await assertRejects(async () => {
      for await (const _chunk of provider.stream!([], [], {})) { /* consume */ }
    }, Error, "Retry after 30 seconds");
    assertEquals(attempts, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
