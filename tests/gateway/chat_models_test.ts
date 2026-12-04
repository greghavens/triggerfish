import { assertEquals } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { namedConversations } from "../../src/core/named_records.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import type { ChatEvent } from "../../src/core/types/chat_event.ts";
import { createChatSession } from "../../src/gateway/chat.ts";

Deno.test("owner chat /model switches the real provider and protects classification routes", async () => {
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "test" as ChannelId,
  });
  const registry = createProviderRegistry();
  const calls: string[] = [];
  for (const name of ["primary", "alternate", "protected"]) {
    registry.register({
      name,
      model: "family/model",
      supportsStreaming: false,
      complete() {
        calls.push(name);
        return Promise.resolve({
          content: "fixture output",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    });
  }
  registry.setDefault("primary");
  registry.registerClassificationOverride(
    "INTERNAL",
    registry.get("protected")!,
  );
  let taint: "PUBLIC" | "INTERNAL" | "RESTRICTED" = "PUBLIC";
  const chat = createChatSession({
    session,
    providerRegistry: registry,
    hookRunner: createHookRunner(createPolicyEngine()),
    getSessionTaint: () => taint,
  });
  const events: ChatEvent[] = [];
  const send = (event: ChatEvent) => events.push(event);
  await withChatSocket(
    chat,
    false,
    () => true,
    () => chat.executeAgentTurn("/model alternate/family/model", send),
  );
  assertEquals(events.at(-1)?.type, "error");
  await chat.executeAgentTurn("/model family/model", send);
  assertEquals(events.at(-1)?.type, "error");
  await chat.executeAgentTurn("/model alternate/family/model", send);
  assertEquals(chat.providerName, "alternate");
  assertEquals(calls, []);
  await chat.executeAgentTurn("Test the selected model.", send);
  assertEquals(calls.at(-1), "alternate");

  taint = "INTERNAL";
  await chat.executeAgentTurn("Test the classification override.", send);
  assertEquals(calls.at(-1), "protected");
  await chat.executeAgentTurn("/models", send);
  assertEquals(
    (events.at(-1) as { text: string }).text.includes(
      "Active model: protected/family/model",
    ),
    true,
  );
  await chat.executeAgentTurn("/model alternate/family/model", send);
  assertEquals(events.at(-1)?.type, "error");

  taint = "RESTRICTED";
  const priorCalls = calls.length;
  await chat.executeAgentTurn("Check the unconfigured restricted route.", send);
  assertEquals(calls.length, priorCalls);
  assertEquals(events.some((event) => event.type === "error" &&
    event.message.includes("classification")), true);

  taint = "PUBLIC";
  await chat.executeAgentTurn("/model default", send);
  assertEquals(chat.providerName, "primary");
  await chat.executeAgentTurn("Test the configured default.", send);
  assertEquals(calls.at(-1), "primary");
});

Deno.test("a reopened owner conversation keeps its route and never silently sends to the default if its model is removed", async () => {
  const dir = await Deno.makeTempDir();
  const freshSession = () => createSession({
    userId: "owner" as UserId,
    channelId: "cli" as ChannelId,
  });
  let session = freshSession();
  const registry = createProviderRegistry();
  const calls: string[] = [];
  const register = (name: string) =>
    registry.register({
      name,
      supportsStreaming: false,
      complete() {
        calls.push(name);
        return Promise.resolve({
          content: "Completed.",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    });
  register("primary");
  register("alternate");
  registry.setDefault("primary");
  const create = (providers = registry) =>
    createChatSession({
      session,
      getSession: () => session,
      resetSession: () => { session = freshSession(); },
      providerRegistry: providers,
      customToolsBaseDir: dir,
      hookRunner: createHookRunner(createPolicyEngine()),
    });
  const send = () => {};
  try {
    const preferences = namedConversations(dir);
    preferences.saveModel("owner:" + session.id, "alternate");
    preferences.saveModel("named:another-chat", "primary");
    const reopened = create();
    assertEquals(reopened.providerName, "alternate");
    const previousId = session.id;
    reopened.clear();
    assertEquals(session.id === previousId, false);
    assertEquals(reopened.providerName, "alternate");
    assertEquals(preferences.readModel("named:another-chat"), "primary");
    const restarted = create();
    assertEquals(restarted.providerName, "alternate");
    await restarted.executeAgentTurn("Hello", send);
    assertEquals(calls, ["alternate"]);
    const removed = createProviderRegistry();
    removed.register(registry.get("primary")!);
    removed.setDefault("primary");
    const missing = create(removed);
    assertEquals(missing.providerName, "unknown");
    try {
      await missing.executeAgentTurn("Hello", send);
    } catch { /* An unavailable route may reject the turn. */ }
    assertEquals(calls, ["alternate"]);
    await missing.executeAgentTurn("/model default", send);
    assertEquals(create().providerName, "primary");
    preferences.saveModel("owner:" + session.id, "alternate");
    assertEquals(create().providerName, "primary");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name:
    "Tidepool /connect binds the masked credential prompt to its owner socket and saves a verified route",
  permissions: { net: false, read: true, write: true, env: true },
  async fn() {
    const dir = await Deno.makeTempDir();
    const path = `${dir}/triggerfish.yaml`;
    const initial =
      `models:\n  primary: { provider: triggerfish }\n  providers: { triggerfish: {} }\nchannels: {}\nclassification: { mode: personal, levels: standard }\n`;
    await Deno.writeTextFile(path, initial);
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    });
    const registry = createProviderRegistry();
    registry.register({
      name: "triggerfish",
      supportsStreaming: false,
      complete: () =>
        Promise.resolve({
          content: "fixture",
          toolCalls: [],
          usage: { inputTokens: 0, outputTokens: 0 },
        }),
    });
    registry.setDefault("triggerfish");
    const keys = new Map<string, string>();
    const chat = createChatSession({
      session,
      providerRegistry: registry,
      providerConfigPath: path,
      hookRunner: createHookRunner(createPolicyEngine()),
      secretStore: {
        getSecret: (name) =>
          Promise.resolve({ ok: true, value: keys.get(name) ?? "" }),
        setSecret: (name, value) => {
          keys.set(name, value);
          return Promise.resolve({ ok: true, value: true });
        },
        deleteSecret: (name) => {
          keys.delete(name);
          return Promise.resolve({ ok: true, value: true });
        },
        listSecrets: () =>
          Promise.resolve({ ok: true, value: [...keys.keys()] }),
      },
    });
    const ownerEndpoint = {};
    const otherEndpoint = {};
    const events: ChatEvent[] = [];
    const prompt = Promise.withResolvers<string>();
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.headers.get("authorization") ?? "");
      assertEquals(new URL(request.url).hostname, "api.llmgateway.io");
      if (!(await request.json()).stream) {
        return Response.json({
          id: "x",
          object: "chat.completion",
          created: 1,
          model: "fixture",
          choices: [{
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop",
          }],
        });
      }
      return Promise.resolve(
        new Response(
          'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
    };
    try {
      const turn = withChatSocket(
        chat,
        true,
        () => true,
        () =>
          chat.executeAgentTurn(
            "/connect llmgateway fixture --key",
            (event) => {
              events.push(event);
              if (event.type === "secret_prompt") prompt.resolve(event.nonce);
            },
          ),
        ownerEndpoint,
        true,
      );
      const nonce = await prompt.promise;
      withChatSocket(
        chat,
        true,
        () => true,
        () => chat.handleSecretPromptResponse(nonce, "wrong-socket-key"),
        otherEndpoint,
        true,
      );
      withChatSocket(
        chat,
        true,
        () => true,
        () => chat.handleSecretPromptResponse(nonce, "correct-socket-key"),
        ownerEndpoint,
        true,
      );
      await turn;
      assertEquals(requests, ["Bearer correct-socket-key"]);
      assertEquals([...keys.values()], ["correct-socket-key"]);
      assertEquals(registry.get("llmgateway")?.model, "fixture");
      assertEquals(registry.getDefault()?.name, "llmgateway");
      const config = await Deno.readTextFile(path);
      assertEquals(config.includes("provider: llmgateway"), true);
      assertEquals(config.includes("secret:provider:llmgateway:apiKey:"), true);
      assertEquals(config.includes("correct-socket-key"), false);
      assertEquals(events.at(-1)?.type, "response");
    } finally {
      globalThis.fetch = originalFetch;
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("an owner model change becomes the persisted gateway route for an independently opened chat", async () => {
  const { readConfigYaml } = await import("../../src/core/config_io.ts");
  const { loadProvidersFromConfig } = await import("../../src/agent/providers/config.ts");
  const dir = await Deno.makeTempDir();
  try {
    const path = dir + "/triggerfish.yaml";
    const initial = {
      primary: { provider: "lmstudio", model: "offline" },
      providers: {
        lmstudio: { model: "offline", endpoint: "http://127.0.0.1:1/v1" },
        triggerfish: { licenseKey: "secret:cloud:licenseKey" },
      },
    };
    await Deno.writeTextFile(path, JSON.stringify({ models: initial }));
    const registry = createProviderRegistry();
    loadProvidersFromConfig(initial, registry);
    function openChat() {
      return createChatSession({
        session: createSession({ userId: "owner" as UserId, channelId: "test" as ChannelId }),
        hookRunner: createHookRunner(createPolicyEngine()),
        providerConfigPath: path,
        providerRegistry: registry,
        customToolsBaseDir: dir,
      });
    }
    const first = openChat();
    const other = openChat();
    assertEquals(other.providerName, "lmstudio");
    await first.executeAgentTurn("/model triggerfish", () => {});
    assertEquals(other.providerName, "triggerfish");
    assertEquals(registry.snapshotForTurn!().getForClassification("INTERNAL")?.name, "triggerfish");
    const written = readConfigYaml(path);
    if (!written.ok) throw Error(written.error);
    const saved = written.value.models as import("../../src/agent/providers/config.ts").ModelsConfig;
    assertEquals(saved.primary, { provider: "triggerfish" });
    assertEquals(saved.providers, initial.providers);
    const restarted = createProviderRegistry();
    loadProvidersFromConfig(saved, restarted);
    assertEquals(restarted.getForClassification("INTERNAL")?.name, "triggerfish");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
