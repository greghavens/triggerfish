import { assert, assertEquals, assertThrows } from "@std/assert";
import { stringify } from "@std/yaml";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import {
  catalogConnection,
  parseGatewayCatalog,
  validateCatalogCredentialReuse,
} from "../../src/agent/providers/gateway_catalog.ts";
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
        baseURL: "https://fixture.example/anthropic/v1",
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

Deno.test("catalog credentials and recipients require local authorization", () => {
  const model = {
    type: "chat",
    modalities: { output: ["text"] },
    api: {
      "chat-completions": {
        base_url: "https://fixture.example/v1",
        sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
      },
    },
  };
  const catalog = parseGatewayCatalog({
    "sample-service": { env: ["UNRELATED_SERVICE_TOKEN"], models: { model } },
    "github-copilot": {
      env: ["UNRELATED_SERVICE_TOKEN"],
      models: {
        model: {
          ...model,
          api: {
            "chat-completions": {
              base_url: "https://api.githubcopilot.com",
              sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
            },
          },
        },
      },
    },
  });
  const service = catalog.get("sample-service")!;
  assertEquals(service.env, []);
  assertThrows(
    () => catalogConnection(service, service.models.get("model")!),
    Error,
    "API base URL",
  );
  const selected = catalogConnection(
    service,
    service.models.get("model")!,
    "https://chosen.example/v1",
  );
  assertEquals(
    selected.models?.model.settings?.baseURL,
    "https://chosen.example/v1",
  );
  const copilot = catalog.get("github-copilot")!;
  const account = catalogConnection(copilot, copilot.models.get("model")!);
  assertEquals(account.catalogProvider, "github-copilot");
  assertEquals(account.env, ["COPILOT_GITHUB_TOKEN"]);
  const prior = {
    model: "old",
    settings: { resourceName: "one" },
    apiKey: "test",
  };
  assertThrows(
    () =>
      validateCatalogCredentialReuse(
        "azure",
        prior,
        { ...prior, settings: { resourceName: "two" } },
        "new",
        false,
      ),
    Error,
    "credential",
  );
  assertThrows(
    () =>
      validateCatalogCredentialReuse(
        "openrouter",
        undefined,
        {
          models: {
            old: { settings: { baseURL: "https://different.example" } },
          },
        },
        "new",
        true,
      ),
    Error,
    "different credential destinations",
  );
});

Deno.test("guided direct connections save a new origin as its own entry and retire only their own rotated key", async () => {
  const {connectChatProvider} = await import("../../src/gateway/chat_connections.ts");
  const {assertRejects} = await import("@std/assert");
  const {parse} = await import("@std/yaml");
  const secrets = createMemorySecretStore();
  const registry = createProviderRegistry();
  const old = "provider:fixture:apiKey:previous";
  await secrets.setSecret(old, "old-fixture");
  const dir = await Deno.makeTempDir();
  const file = dir + "/triggerfish.yaml";
  const previousFetch = globalThis.fetch;
  const fixture = {model:"m",package:"openai-compatible",settings:{baseURL:"https://one.example/v1"},apiKey:"secret:"+old};
  let expectedKey = "new-fixture";
  let verifications = 0;
  const refused: (string|null)[] = [];
  const saved = async () => (parse(await Deno.readTextFile(file)) as {models:{providers:Record<string,Record<string,unknown>>}}).models.providers;
  try {
    await Deno.writeTextFile(file, stringify({ models:{primary:{provider:"fixture",model:"m"},providers:{fixture}},channels:{} }));
    globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      assertEquals(new URL(request.url).origin, "https://two.example");
      const authorization = request.headers.get("authorization");
      if (authorization !== "Bearer " + expectedKey) {
        refused.push(authorization);
        return Promise.resolve(Response.json({error:{message:"unauthorized"}},{status:401}));
      }
      verifications++;
      return Promise.resolve(Response.json({id:"fixture",object:"chat.completion",created:123,model:"m",
        choices:[{index:0,message:{role:"assistant",content:"OK"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}}));
    };
    const connect = (baseURL:string,key?:string) => connectChatProvider(file,registry,secrets,{name:"fixture",model:"m",guided:true,baseURL},key,()=>true);
    await assertRejects(()=>connect("http://two.example/v1", "new-fixture"), Error, "valid model API");
    // A keyless connect to a new origin never sends the saved key; the endpoint
    // refuses it and nothing is saved.
    const before = await Deno.readTextFile(file);
    await assertRejects(()=>connect("https://two.example/v1"));
    assert(refused.length > 0);
    assert(refused.every((sent) => sent !== "Bearer old-fixture"));
    assertEquals(await Deno.readTextFile(file), before);
    assertEquals(verifications,0);
    // A new origin is a new connection: the saved one keeps its URL and key.
    await connect("https://two.example/v1", "new-fixture");
    assertEquals(verifications,1);
    const added = await saved();
    assertEquals(added.fixture, fixture);
    assertEquals(Object.keys(added).sort(), ["fixture","m"]);
    assertEquals((added.m.settings as Record<string,unknown>).baseURL, "https://two.example/v1");
    assertEquals(added.m.package, "openai-compatible");
    assertEquals((await secrets.getSecret(old)).ok,true);
    const firstKey = added.m.apiKey as string;
    // A new key for the same model at the same URL rotates that entry only.
    expectedKey = "newer-fixture";
    await connect("https://two.example/v1", "newer-fixture");
    const rotated = await saved();
    assertEquals(rotated.fixture, fixture);
    assertEquals(Object.keys(rotated).sort(), ["fixture","m"]);
    assert(rotated.m.apiKey !== firstKey);
    assertEquals((await secrets.getSecret(firstKey.slice(7))).ok,false);
    assertEquals((await secrets.getSecret(old)).ok,true);
    const resolved = await loadConfigWithSecrets(file,secrets);
    assertEquals(resolved.ok && resolved.value.models.providers.m.apiKey,"newer-fixture");
    assertEquals(resolved.ok && resolved.value.models.providers.fixture.apiKey,"old-fixture");
  } finally { globalThis.fetch = previousFetch; await Deno.remove(dir,{recursive:true}); }
});

Deno.test("guided Cloud sign-in rejects an insecure saved gateway before sending its license", async () => {
  const {connectChatProvider} = await import("../../src/gateway/chat_connections.ts");
  const {assertRejects} = await import("@std/assert");
  const dir = await Deno.makeTempDir();
  const file = dir + "/triggerfish.yaml";
  const secrets = createMemorySecretStore();
  await secrets.setSecret("provider:triggerfish:licenseKey:previous","fixture");
  const previousFetch = globalThis.fetch;
  try {
    await Deno.writeTextFile(file,stringify({models:{primary:{provider:"triggerfish"},providers:{triggerfish:{gatewayUrl:"http://remote.example",licenseKey:"secret:provider:triggerfish:licenseKey:previous"}}},channels:{}}));
    let calls = 0;
    globalThis.fetch = async () => {calls++; return new Response(null,{status:401});};
    await assertRejects(()=>connectChatProvider(file,createProviderRegistry(),secrets,{name:"triggerfish",guided:true},undefined,()=>true),Error,"HTTPS or loopback");
    assertEquals(calls,0);
  } finally {globalThis.fetch = previousFetch; await Deno.remove(dir,{recursive:true});}
});
