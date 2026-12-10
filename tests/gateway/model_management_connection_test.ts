import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createModelManagement } from "../../src/gateway/startup/services/model_management.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import { createTriggerfishProvider } from "../../src/agent/providers/triggerfish.ts";
import { monitorProviderRegistry } from "../../src/agent/providers/monitoring.ts";
import { checkChatModelAvailability } from "../../src/gateway/startup/services/chat_model_availability.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { resolveConfigPath } from "../../src/cli/config/paths.ts";
import { stringify } from "@std/yaml";
import type { SecretStore } from "../../src/core/secrets/keychain/keychain.ts";

Deno.test("gateway status verifies the license and distinguishes a failed request from an offline endpoint", async () => {
  let checks = 0;
  const fixture = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      assertEquals(request.method, "GET");
      assertEquals(new URL(request.url).pathname, "/v1/license/validate");
      checks++;
      return request.headers.get("authorization") === "Bearer valid-fixture-key"
        ? Response.json({ valid: true })
        : new Response(null, { status: 401 });
    },
  );
  const gatewayUrl = `http://127.0.0.1:${fixture.addr.port}`;
  const target = createTriggerfishProvider({
    gatewayUrl,
    licenseKey: "valid-fixture-key",
  });
  const success = { outcome: "success", at: Date.now() };
  try {
    assertEquals(
      await checkChatModelAvailability(target, undefined),
      "authenticated",
    );
    assertEquals(
      await checkChatModelAvailability(target, undefined, success),
      "ready",
    );
    assertEquals(
      await checkChatModelAvailability(target, undefined, {
        ...success,
        outcome: "failed",
      }),
      "failed",
    );
    assertEquals(checks, 1);
    assertEquals(
      await checkChatModelAvailability(
        createTriggerfishProvider({
          gatewayUrl,
          licenseKey: "revoked-fixture-key",
        }),
        undefined,
        success,
      ),
      "unauthorized",
    );
  } finally {
    await fixture.shutdown();
  }
  assertEquals(
    await checkChatModelAvailability(
      createTriggerfishProvider({
        gatewayUrl,
        licenseKey: "valid-fixture-key",
      }),
      undefined,
      success,
    ),
    "offline",
  );
});

Deno.test("model management verifies replacements and preserves frozen and reviewed routes", async () => {
  const root = await Deno.makeTempDir();
  const observed: string[] = [];
  const fixture = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const key = request.headers.get("authorization") ?? "";
      observed.push(key);
      if (key !== "Bearer valid-fixture-key") {
        return new Response(null, {
          status: 401,
        });
      }
      return Response.json({
        id: "fixture",
        model: "secondary",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 6,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 2 },
        },
      });
    },
  );
  try {
    const modelConnection = {
      package: "openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${fixture.addr.port}/v1` },
    };
    const config: TriggerFishConfig = {
      models: {
        primary: { provider: "main", model: "original" },
        providers: {
          main: modelConnection,
          fixture: { ...modelConnection, model: "secondary" },
        },
        classification_models: {
          RESTRICTED: { provider: "main", model: "restricted" },
        },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    const path = resolveConfigPath(root);
    await Deno.writeTextFile(path, stringify(config));
    const monitored = monitorProviderRegistry(createProviderRegistry(), root);
    const registry = monitored.registry;
    loadProvidersFromConfig(config.models, registry, monitored.retryPolicy);
    const pinned = registry.snapshotForTurn!();
    const keys = new Map<string, string>();
    const store: SecretStore = {
      getSecret: (key) =>
        Promise.resolve({ ok: true, value: keys.get(key) ?? "" }),
      setSecret: (key, value) => {
        keys.set(key, value);
        return Promise.resolve({ ok: true, value: true });
      },
      deleteSecret: (key) => {
        keys.delete(key);
        return Promise.resolve({ ok: true, value: true });
      },
      listSecrets: () => Promise.resolve({ ok: true, value: [...keys.keys()] }),
    };
    const management = createModelManagement(root, config, registry, store);
    const validate = async (
      request: Record<string, unknown>,
      authenticated = true,
    ) => {
      const replies: Record<string, unknown>[] = [];
      const channel = {
        readyState: WebSocket.OPEN,
        send: (message: string) => replies.push(JSON.parse(message)),
      } as unknown as WebSocket;
      await withChatSocket(
        channel,
        authenticated,
        () => true,
        () => management.handle({ ...request, requestId: "fixture" }, channel),
        channel,
      );
      return replies.at(-1);
    };
    assertEquals(await validate({ action: "list" }, false), undefined);
    const badRotation = await validate({
      action: "rotate",
      provider: "fixture",
      apiKey: "bad-fixture-key",
    });
    assertEquals(badRotation?.type, "error");
    assertEquals(keys.size, 0);
    const rotation = await validate({
      action: "rotate",
      provider: "fixture",
      apiKey: "valid-fixture-key",
    });
    assertEquals(rotation?.type, "list_result");
    assertEquals(keys.size, 1);
    const saved = await Deno.readTextFile(path);
    assertStringIncludes(saved, "secret:provider:fixture:apiKey");
    assert(!saved.includes("valid-fixture-key"));
    const probe = await validate({
      action: "probe",
      provider: "fixture",
      model: "secondary",
    });
    assertEquals(probe?.type, "probe_result");
    assertEquals(
      (probe?.model as { lastCall: { outcome: string } }).lastCall.outcome,
      "success",
    );
    assertEquals(observed, [
      "Bearer bad-fixture-key",
      "Bearer valid-fixture-key",
      "Bearer valid-fixture-key",
    ]);
    assertEquals(
      (await validate({ action: "disconnect", provider: "main" }))?.type,
      "error",
    );
    const edited = saved.replace("model: original", "model: updated");
    assert(edited !== saved);
    await Deno.writeTextFile(path, edited);
    assertEquals((await validate({ action: "reload" }))?.type, "list_result");
    assertEquals(registry.getDefault()?.model, "updated");
    assertEquals(pinned.getDefault()?.model, "original");
    assertEquals(
      registry.getForClassification("RESTRICTED")?.model,
      "restricted",
    );
    assertEquals(
      (await validate({ action: "disconnect", provider: "fixture" }))?.type,
      "list_result",
    );
    assertEquals(registry.get("fixture"), undefined);
    assertEquals(keys.size, 0);
  } finally {
    await fixture.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("protected local inventory probes use the configured credential only at its bound origin", async () => {
  const target = {
    name: "omlx",
    model: "selected",
    supportsStreaming: false,
    complete: () => Promise.reject(),
  };
  const baseURL = "http://127.0.0.1:9876/v1";
  const connection = {
    settings: { baseURL },
    apiKey: "fixture-key",
    models: { selected: { modelID: "remote" } },
  };
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      const expected = request.url === baseURL + "/models"
        ? "Bearer fixture-key"
        : null;
      assertEquals(request.headers.get("authorization"), expected);
      return Promise.resolve(
        expected
          ? Response.json({ data: [{ id: "remote" }] })
          : new Response(null, { status: 401 }),
      );
    };
    assertEquals(
      await checkChatModelAvailability(target, connection),
      "reachable",
    );
    assertEquals(
      await checkChatModelAvailability(
        { ...target, model: "removed" },
        connection,
      ),
      "missing",
    );
    assertEquals(
      await checkChatModelAvailability(target, {
        ...connection,
        models: {
          selected: { settings: { baseURL: "https://other.example.test/v1" } },
        },
      }),
      "unauthorized",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("model management reload keeps the shared models config in step, reviewed-route allowlists included", async () => {
  const root = await Deno.makeTempDir();
  try {
    const connection = (port: number, model: string) => ({
      model,
      package: "openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${port}/v1` },
    });
    const config: TriggerFishConfig = {
      models: {
        primary: { provider: "vllm", model: "model-a" },
        providers: { vllm: connection(8000, "model-a") },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    const path = resolveConfigPath(root);
    await Deno.writeTextFile(path, stringify(config));
    const registry = createProviderRegistry();
    loadProvidersFromConfig(config.models, registry);
    const keys = new Map<string, string>();
    const store: SecretStore = {
      getSecret: (key) =>
        Promise.resolve({ ok: true, value: keys.get(key) ?? "" }),
      setSecret: (key, value) => {
        keys.set(key, value);
        return Promise.resolve({ ok: true, value: true });
      },
      deleteSecret: (key) => {
        keys.delete(key);
        return Promise.resolve({ ok: true, value: true });
      },
      listSecrets: () => Promise.resolve({ ok: true, value: [...keys.keys()] }),
    };
    const management = createModelManagement(root, config, registry, store);
    // What a connect saves: a second, independent connection on :8001, plus
    // a reviewed-route allowlist edit, which applies live like the rest.
    const saved = {
      ...config,
      models: {
        ...config.models,
        primary: { provider: "model-b", model: "model-b" },
        providers: {
          vllm: connection(8000, "model-a"),
          "model-b": {
            ...connection(8001, "model-b"),
            catalogProvider: "vllm",
          },
        },
        live_route_allowlists: { PUBLIC: ["vllm"] },
      },
    };
    await Deno.writeTextFile(path, stringify(saved));
    await management.reload(() => true);
    assertEquals(registry.getDefault()?.name, "model-b");
    assertEquals(Object.keys(config.models.providers).sort(), [
      "model-b",
      "vllm",
    ]);
    assertEquals(config.models.primary.provider, "model-b");
    assertEquals(config.models.providers.vllm, connection(8000, "model-a"));
    assertEquals(config.models.live_route_allowlists, { PUBLIC: ["vllm"] });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
