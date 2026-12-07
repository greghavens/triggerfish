import { assert, assertEquals, assertRejects } from "@std/assert";
import { stringify } from "@std/yaml";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { resolveConfigPath } from "../../src/cli/config/paths.ts";
import { loadConfig } from "../../src/core/config.ts";
import { createMemorySecretStore } from "../../src/core/secrets/keychain/keychain.ts";
import { buildWebTools } from "../../src/gateway/startup/factory/web_tools.ts";
import { createModelConnectionSetup } from "../../src/gateway/startup/services/model_connection_setup.ts";

Deno.test("Tidepool connects a Triggerfish account after an email sign-in callback", async () => {
  const directory = await Deno.makeTempDir();
  const path = resolveConfigPath(directory);
  const registry = createProviderRegistry();
  const secrets = createMemorySecretStore();
  const socket = {};
  const replies: Record<string, unknown>[] = [];
  const dispatched = Promise.withResolvers<{ port: number; flow_id: string }>();
  const license = "tf_test_" + crypto.randomUUID();
  const account = "owner@example.test";
  const fetchCallback = globalThis.fetch;
  let reloaded = false;
  const setup = createModelConnectionSetup(
    path,
    registry,
    secrets,
    (current) => {
      reloaded = current();
      return Promise.resolve();
    },
    () => {},
  );
  let pending: Promise<boolean> | undefined;
  try {
    await Deno.writeTextFile(
      path,
      stringify({
        models: { primary: { provider: "ollama", model: "fixture" } },
        channels: {},
      }),
    );
    const startingConfig = loadConfig(path);
    assert(startingConfig.ok);
    const { searchProvider } = buildWebTools(
      startingConfig.value,
      directory,
      secrets,
    );
    assert(searchProvider);
    const query = "fixture query";
    assertEquals((await searchProvider.search(query)).ok, false);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      switch (new URL(request.url).pathname) {
        case "/v1/setup/magic-link": {
          assertEquals(request.method, "POST");
          const body = await request.json();
          assertEquals(body.email, account);
          dispatched.resolve(body);
          return Response.json({ sent: true });
        }
        case "/v1/license/validate":
          assertEquals(
            request.headers.get("authorization"),
            `Bearer ${license}`,
          );
          return Response.json({ valid: true });
        case "/v1/search/web":
          assertEquals(request.method, "POST");
          assertEquals(
            request.headers.get("authorization"),
            `Bearer ${license}`,
          );
          assertEquals(await request.json(), { q: query, count: 1 });
          return Response.json({
            web: {
              results: [{
                title: "Fixture",
                url: "https://example.test",
                description: "A result from the Gateway search proxy.",
              }],
            },
          });
        default:
          throw new Error("Unexpected network request from model setup");
      }
    };
    pending = setup.handle(
      {
        action: "setup_triggerfish_account",
        method: "magic_link",
        email: account,
      },
      socket,
      () => true,
      (reply) => replies.push(reply),
    );
    const { port, flow_id } = await Promise.race([
      dispatched.promise,
      pending.then(() => {
        throw new Error(
          "Account setup finished without sending the sign-in link",
        );
      }),
    ]);
    const callback = new URL(`http://127.0.0.1:${port}/callback`);
    callback.search = new URLSearchParams({ flow_id, key: license }).toString();
    const response = await fetchCallback(callback);
    assertEquals(response.status, 200);
    await response.text();
    assert(await pending);
    assertEquals(replies, [
      { type: "setup_magic_link_sent" },
      { type: "setup_connected", reference: "triggerfish", needsSignIn: false },
    ]);
    assert(reloaded);
    assertEquals(registry.getDefault()?.name, "triggerfish");
    const connectedConfig = loadConfig(path);
    assert(connectedConfig.ok);
    assertEquals(connectedConfig.value.web?.search?.provider, "cloud");
    const search = await searchProvider.search(query, { maxResults: 1 });
    assert(search.ok);
    assertEquals(search.value.results, [{
      title: "Fixture",
      url: "https://example.test",
      snippet: "A result from the Gateway search proxy.",
    }]);
    const config = await Deno.readTextFile(path);
    assert(!config.includes(license));
    const names = await secrets.listSecrets();
    assert(names.ok);
    assertEquals(names.value.length, 1);
    assertEquals(await secrets.getSecret(names.value[0]), {
      ok: true,
      value: license,
    });
  } finally {
    setup.close(socket);
    await pending;
    globalThis.fetch = fetchCallback;
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("Closing Tidepool account setup cancels signup and closes its callback", async () => {
  const setup = createModelConnectionSetup(
    "unused-on-cancel",
    createProviderRegistry(),
    createMemorySecretStore(),
    () => Promise.reject(new Error("Cancelled signup must not reload models")),
    () => {},
  );
  const socket = {};
  const replies: Record<string, unknown>[] = [];
  const pending = setup.handle(
    {
      action: "setup_triggerfish_account",
      method: "signup",
    },
    socket,
    () => true,
    (reply) => replies.push(reply),
  );
  try {
    assertEquals(replies[0]?.type, "setup_login");
    const checkout = new URL(String(replies[0].url));
    assertEquals(checkout.pathname, "/setup/checkout");
    assert(checkout.searchParams.has("flow_id"));
    const port = checkout.searchParams.get("port");
    assert(port);
    await setup.handle(
      { action: "setup_cancel" },
      socket,
      () => true,
      () => {},
    );
    const reopened: Record<string, unknown>[] = [];
    assert(
      await setup.handle(
        { action: "setup_catalog" },
        socket,
        () => true,
        (reply) => reopened.push(reply),
      ),
    );
    assertEquals(reopened[0]?.type, "setup_catalog");
    assert(await pending);
    assertEquals(replies.length, 1);
    await assertRejects(() =>
      fetch(`http://127.0.0.1:${port}/callback`, {
        signal: AbortSignal.timeout(1000),
      })
    );
  } finally {
    setup.close(socket);
    await pending;
  }
});
