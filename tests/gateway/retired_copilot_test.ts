import { assert, assertEquals, assertRejects } from "@std/assert";
import { stringify } from "@std/yaml";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import { providerOAuthSecretName } from "../../src/agent/providers/gateway_oauth.ts";
import { loadConfigWithSecrets } from "../../src/core/config.ts";
import { resolveConfigPath } from "../../src/cli/config/paths.ts";
import { createMemorySecretStore } from "../../src/core/secrets/keychain/keychain.ts";
import { retireCopilotAccounts } from "../../src/gateway/startup/retired_copilot.ts";
import { createModelManagement } from "../../src/gateway/startup/services/model_management.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";

Deno.test("retired Copilot config boots, preserves explicit routes and shared references, and supports disconnect", async () => {
  const root = await Deno.makeTempDir();
  const path = resolveConfigPath(root);
  const store = createMemorySecretStore();
  const oauth = {
    audience: "https://api.github.com",
    deviceUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    clientId: "fixture",
  };
  const grant = providerOAuthSecretName("legacy", oauth);
  const shared = "provider:legacy:apiKey";
  const owned = "provider:old:apiKey";
  const providers = {
    legacy: {
      model: "retired",
      account: "copilot",
      oauth,
      apiKey: "secret:" + shared,
    },
    old: { model: "unused", account: "copilot", apiKey: "secret:" + owned },
    active: {
      model: "local",
      package: "openai-compatible",
      settings: { baseURL: "http://localhost:1234/v1" },
      apiKey: "secret:" + shared,
    },
  };
  try {
    for (const key of [grant, owned, shared, "unrelated"]) {
      await store.setSecret(key, "fixture");
    }
    await Deno.writeTextFile(
      path,
      stringify({
        models: {
          primary: { provider: "legacy", model: "retired" },
          providers,
        },
        channels: {},
      }),
    );
    await retireCopilotAccounts(path, store);
    const once = await Deno.readTextFile(path);
    await retireCopilotAccounts(path, store);
    assertEquals(await Deno.readTextFile(path), once);
    assertEquals((await store.getSecret(owned)).ok, false);
    assertEquals((await store.getSecret(grant)).ok, false);
    assert((await store.getSecret(shared)).ok);
    assert((await store.getSecret("unrelated")).ok);
    const config = await loadConfigWithSecrets(path, store);
    assert(config.ok);
    const registry = createProviderRegistry();
    loadProvidersFromConfig(config.value.models, registry);
    const selected = registry.getDefault()!;
    assertEquals(selected.name, "legacy");
    await assertRejects(() => selected.complete([], [], {}), Error, "retired");
    const management = createModelManagement(
      root,
      config.value,
      registry,
      store,
    );
    const replies: Record<string, unknown>[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      send: (message: string) => replies.push(JSON.parse(message)),
    } as unknown as WebSocket;
    await withChatSocket(
      socket,
      true,
      () => true,
      () =>
        management.handle({
          action: "disconnect",
          provider: "old",
          requestId: "fixture",
        }, socket),
      socket,
    );
    assertEquals(replies.at(-1)?.type, "list_result");
    const after = await loadConfigWithSecrets(path, store);
    assert(after.ok);
    assertEquals(after.value.models.providers.old, undefined);
    assertEquals(after.value.models.providers.active.apiKey, "fixture");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
