import { assertEquals } from "@std/assert";
import OpenAI from "openai";
import { completeCodexModel } from "../../src/agent/providers/openai_codex.ts";

Deno.test("Codex submits Triggerfish functions and replays their results without server-side tools", async () => {
  const input: Record<string, unknown>[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      assertEquals(new URL(request.url).pathname, "/v1/responses");
      input.push(await request.json());
      const output = input.length === 1
        ? [{
          type: "reasoning",
          id: "rs_fixture",
          summary: [],
          encrypted_content: "fixture_reasoning",
        }, {
          type: "function_call",
          id: "fc_fixture",
          call_id: "call_fixture",
          name: "read_file",
          arguments: '{"path":"README.md"}',
        }]
        : [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Verified" }],
        }];
      return Response.json({
        status: "completed",
        output,
        usage: {
          input_tokens: 10,
          output_tokens: 8,
          input_tokens_details: { cached_tokens: 6, cache_write_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 3 },
        },
      });
    },
  );
  try {
    const client = new OpenAI({
      apiKey: "test",
      baseURL: `http://127.0.0.1:${server.addr.port}/v1`,
      maxRetries: 0,
    });
    const request = { role: "user", content: "Review the README." };
    const tools = [{
      type: "function",
      function: { name: "read_file", parameters: { type: "object" } },
    }];
    const first = await completeCodexModel(client, "gpt-5.3-codex", 1024, [
      request,
    ], tools);
    assertEquals(first.usage, {
      inputTokens: 10,
      outputTokens: 8,
      cachedInputTokens: 6,
      cacheWriteInputTokens: 0,
      reasoningTokens: 3,
    });
    assertEquals(first.toolCalls, [{
      id: "call_fixture",
      type: "function",
      function: { name: "read_file", arguments: '{"path":"README.md"}' },
    }]);
    assertEquals(input[0].store, false);
    assertEquals(input[0].tools, [{
      type: "function",
      name: "read_file",
      parameters: { type: "object" },
      strict: false,
    }]);
    const assistant = {
      role: "assistant",
      content: first.content,
      tool_calls: first.toolCalls,
      reasoningBlocks: first.reasoningBlocks,
    };
    const output = {
      role: "tool",
      content: "README contents",
      tool_call_id: "call_fixture",
    };
    const result = await completeCodexModel(client, "gpt-5.3-codex", 1024, [
      request,
      assistant,
      output,
    ], tools);
    assertEquals(result.content, "Verified");
    assertEquals(input[1].input, [
      {
        role: "user",
        content: [{ type: "input_text", text: "Review the README." }],
      },
      {
        type: "reasoning",
        id: "rs_fixture",
        summary: [],
        encrypted_content: "fixture_reasoning",
      },
      {
        type: "function_call",
        call_id: "call_fixture",
        name: "read_file",
        arguments: '{"path":"README.md"}',
      },
      {
        type: "function_call_output",
        call_id: "call_fixture",
        output: "README contents",
      },
    ]);
  } finally {
    await server.shutdown();
  }
});
