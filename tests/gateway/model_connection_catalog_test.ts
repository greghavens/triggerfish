import { assert, assertEquals } from "@std/assert";
import { stringify } from "@std/yaml";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import { loadConfigWithSecrets } from "../../src/core/config.ts";
import { createMemorySecretStore } from "../../src/core/secrets/keychain/keychain.ts";
import { createModelConnectionSetup } from "../../src/gateway/startup/services/model_connection_setup.ts";

Deno.test("Tidepool discovers and saves a catalog provider with its model's native API", async () => {
  const dir = await Deno.makeTempDir();
  const path = dir + "/triggerfish.yaml";
  const registry = createProviderRegistry();
  const secrets = createMemorySecretStore();
  const setup = createModelConnectionSetup(
    path,
    registry,
    secrets,
    async () => {},
    () => {},
  );
  const socket = {};
  const fetchOriginal = globalThis.fetch;
  const messages = [{ role: "user" as const, content: "Reply with OK." }];
  const requests: string[] = [];

  try {
    await Deno.writeTextFile(
      path,
      stringify({
        models: { primary: { provider: "ollama", model: "fixture" } },
        channels: {},
      }),
    );
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "models.opencode.ai") {
        return Response.json({
          "fixture-gateway": {
            name: "Fixture Gateway",
            env: ["FIXTURE_API_KEY"],
            models: {
              "claude-test": {
                id: "claude-remote",
                name: "Claude Test",
                type: "chat",
                modalities: { output: ["text"] },
                recommended_api: "messages",
                api: {
                  "chat-completions": {
                    base_url: "https://fixture.example/openai/v1",
                    sdk: {
                      opencodeai: "@opencode/ai/providers/openai-compatible",
                    },
                  },
                  messages: {
                    base_url: "https://fixture.example/anthropic/v1",
                    sdk: {
                      opencodeai: "@opencode/ai/providers/anthropic-compatible",
                    },
                  },
                },
                limit: { context: 64_000, output: 4096 },
              },
            },
          },
        });
      }
      requests.push(url.href);
      assertEquals(url.href, "https://fixture.example/anthropic/v1/messages");
      assertEquals(request.headers.get("x-api-key"), "fixture-secret");
      const body = await request.json();
      assertEquals(body.model, "claude-remote");
      assertEquals(body.messages[0].content[0].text, "Reply with OK.");
      const packets = [
        {
          type: "message_start",
          message: {
            id: "msg-test",
            type: "message",
            role: "assistant",
            model: "claude-remote",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "OK" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      return new Response(
        packets.map((packet) =>
          `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`
        ).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    const handle = async (request: Record<string, unknown>) => {
      const replies: Record<string, unknown>[] = [];
      assert(
        await setup.handle(
          request,
          socket,
          () => true,
          (reply) => replies.push(reply),
        ),
      );
      assertEquals(replies.length, 1);
      return replies[0];
    };

    const catalog = await handle({ action: "setup_catalog" });
    assertEquals(catalog.catalogAvailable, true);
    assert(
      (catalog.presets as { id: string }[]).some(({ id }) =>
        id === "fixture-gateway"
      ),
    );

    const provider = "fixture-gateway";
    assertEquals(
      await handle({
        action: "setup_discover_models",
        provider,
        catalog: true,
      }),
      {
        type: "setup_models",
        models: [{ id: "claude-test", label: "Claude Test" }],
      },
    );
    assertEquals(
      await handle({
        action: "setup_save",
        provider,
        model: "claude-test",
        catalog: true,
        apiKey: "fixture-secret",
      }),
      {
        type: "setup_connected",
        reference: "fixture-gateway/claude-test",
        needsSignIn: false,
      },
    );

    assert(!(await Deno.readTextFile(path)).includes("fixture-secret"));
    const loaded = await loadConfigWithSecrets(path, secrets);
    assert(loaded.ok);
    const restarted = createProviderRegistry();
    loadProvidersFromConfig(loaded.value.models, restarted);
    const model = restarted.getDefault();
    assert(model?.stream);
    assertEquals(model.contextWindow, 64_000);
    const chunks = await Array.fromAsync(model.stream(messages, [], {}));
    assertEquals(chunks.map((chunk) => chunk.text).join(""), "OK");
    assertEquals(chunks.at(-1)?.usage?.inputTokens, 3);
    assertEquals(requests.length, 2);
  } finally {
    setup.close(socket);
    globalThis.fetch = fetchOriginal;
    await Deno.remove(dir, { recursive: true });
  }
});
