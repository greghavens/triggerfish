import { assert, assertEquals } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import type { LlmMessage } from "../../src/agent/llm.ts";

Deno.test("gateway alias, primary model, auth, tool replay, and streaming use the configured API", async () => {
  const requests: {
    path: string;
    key: string | null;
    body: Record<string, unknown>;
  }[] = [];
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (request) => {
    const body = await request.json();
    requests.push({
      path: new URL(request.url).pathname,
      key: request.headers.get("authorization"),
      body,
    });
    const toolCalls = requests.length === 1
      ? [{
        index: 0,
        id: "call_1",
        type: "function",
        function: { name: "echo", arguments: '{"value":"works"}' },
      }]
      : undefined;
    const message = toolCalls
      ? { tool_calls: toolCalls }
      : { content: "confirmed" };
    const common = {
      object: "chat.completion.chunk",
      id: "test",
      created: 1,
      model: "backend/coder",
    };
    const choice = {
      index: 0,
      finish_reason: toolCalls ? "tool_calls" : "stop",
    };
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    if (!body.stream) {
      return Response.json({
        ...common,
        usage,
        choices: [{ ...choice, message }],
      });
    }
    const events = [
      {
        ...common,
        choices: [{ index: 0, delta: { role: "assistant", ...message } }],
      },
      { ...common, usage, choices: [{ ...choice, delta: {} }] },
    ];
    return new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const registry = createProviderRegistry();
    loadProvidersFromConfig({
      primary: { provider: "company", model: "coder" },
      providers: {
        triggerfish: { licenseKey: "fixture-license" },
        company: {
          model: "fallback",
          apiKey: "fixture-key",
          package: "@ai-sdk/openai-compatible",
          settings: {
            baseURL: `http://127.0.0.1:${server.addr.port}/gateway/v1`,
          },
          models: { coder: { modelID: "backend/coder", contextWindow: 8192 } },
        },
      },
      classification_models: {
        CONFIDENTIAL: { provider: "company", model: "fallback" },
      },
    }, registry);
    const provider = registry.getDefault();
    assert(provider?.stream);
    assertEquals(provider.model, "coder");
    assertEquals(provider.contextWindow, 8192);
    assertEquals(registry.get("triggerfish")?.name, "triggerfish");
    assertEquals(
      registry.getClassificationOverride?.("CONFIDENTIAL")?.model,
      "fallback",
    );
    assertEquals(
      registry.listModels?.().map(({ name, model }) => [name, model]).sort(),
      [
        ["company", "coder"],
        ["company", "fallback"],
        ["triggerfish", undefined],
      ],
    );
    const messages: LlmMessage[] = [{ role: "user", content: "Call echo." }];
    const tools = [{
      type: "function",
      function: {
        name: "echo",
        description: "Echo input.",
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
        },
      },
    }];
    const completion = await provider.complete(messages, tools, {});
    assertEquals(completion.toolCalls.length, 1);
    const history = [
      ...messages,
      {
        role: "assistant",
        content: "",
        tool_calls: completion.toolCalls,
        reasoningBlocks: completion.reasoningBlocks,
      },
      { role: "tool", content: "works", tool_call_id: "call_1" },
    ];
    const chunks = await Array.fromAsync(provider.stream(history, tools, {}));
    assertEquals(chunks.map(({ text }) => text).join(""), "confirmed");
    assertEquals(chunks.at(-1)?.usage, {
      inputTokens: 3,
      outputTokens: 2,
      cachedInputTokens: 0,
      reasoningTokens: 0,
    });
    assertEquals(
      requests.map(({ path, key, body }) => [path, key, body.model]),
      [
        ["/gateway/v1/chat/completions", "Bearer fixture-key", "backend/coder"],
        ["/gateway/v1/chat/completions", "Bearer fixture-key", "backend/coder"],
      ],
    );
    const replay = requests[1].body.messages as Record<string, unknown>[];
    assert(
      replay.some(({ role, tool_call_id }) =>
        role === "tool" && tool_call_id === "call_1"
      ),
    );
  } finally {
    await server.shutdown();
  }
});

Deno.test("native Messages gateways preserve signed reasoning and keep transport errors free of credentials", async () => {
  const captured: unknown[] = [];
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen() {},
  }, async (request) => {
    const body = await request.json();
    captured.push([
      new URL(request.url).pathname,
      request.headers.get("x-api-key"),
      body,
    ]);
    if (captured.length === 2) {
      return Response.json({
        error: {
          type: "authentication_error",
          message: "credential echoed by fixture",
        },
      }, { status: 401 });
    }
    const message = {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: "claude-fixture",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 0 },
    };
    if (!body.stream) {
      return Response.json({
        ...message,
        content: [
          {
            type: "thinking",
            thinking: "thinking fixture",
            signature: "fixture-signature",
          },
          {
            type: "tool_use",
            id: "toolu_fixture",
            name: "echo",
            input: { value: "works" },
          },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 5, output_tokens: 3 },
      });
    }
    const events = [
      { type: "message_start", message },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "thinking fixture" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "fixture-signature" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: {
          type: "tool_use",
          id: "toolu_fixture",
          name: "echo",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"value":"works"}' },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 3 },
      },
      { type: "message_stop" },
    ];
    return new Response(
      events.map((event) =>
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      ).join(""),
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  });
  try {
    const registry = createProviderRegistry();
    loadProvidersFromConfig({
      primary: { provider: "native", model: "claude-fixture" },
      providers: {
        native: {
          apiKey: "fixture-key",
          package: "anthropic-compatible",
          settings: { baseURL: `http://127.0.0.1:${server.addr.port}/v1` },
        },
      },
    }, registry);
    const provider = registry.getDefault()!;
    const user = { role: "user", content: "Call the echo tool." };
    const tools = [{
      type: "function",
      function: {
        name: "echo",
        description: "Echo input.",
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
        },
      },
    }];
    const result = await provider.complete([user], tools, {});
    assertEquals(result.reasoning, "thinking fixture");
    assertEquals(result.toolCalls.length, 1);
    assertEquals(result.finishReason, "tool_calls");
    const error = await provider.complete(
      [
        user,
        {
          role: "assistant",
          content: "",
          tool_calls: result.toolCalls,
          reasoningBlocks: result.reasoningBlocks,
        } as LlmMessage,
        {
          role: "tool",
          content: "works",
          tool_call_id: "toolu_fixture",
        } as LlmMessage,
      ],
      tools,
      {},
    ).then(() => "", (error: Error) => error.message);
    assertEquals(error, "native request failed (401).");
    const [path, key, replay] = captured[1] as [
      string,
      string,
      { messages: { content: unknown }[] },
    ];
    assertEquals(path, "/v1/messages");
    assertEquals(key, "fixture-key");
    assert(JSON.stringify(replay.messages).includes("fixture-signature"));
  } finally {
    await server.shutdown();
  }
});
