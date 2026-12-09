import { triggerfishCheckoutUrl } from "../../src/dive/cloud_server.ts";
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
    assertEquals(connectedConfig.value.web?.search?.provider, undefined);
    assertEquals((await searchProvider.search(query)).ok, false);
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

Deno.test("device sign-in connects an existing paid account without starting checkout and preserves explicit search settings", async () => {
  const directory = await Deno.makeTempDir();
  const path = resolveConfigPath(directory);
  const fetcher = globalThis.fetch;
  const license = "tf_test_" + crypto.randomUUID();
  const setup = createModelConnectionSetup(
    path,
    createProviderRegistry(),
    createMemorySecretStore(),
    () => Promise.resolve(),
    () => {},
  );
  const socket = {};
  const replies: Record<string, unknown>[] = [];
  const search = { provider: "brave", api_key: "fixture" };
  try {
    await Deno.writeTextFile(
      path,
      stringify({
        models: { primary: { provider: "ollama", model: "fixture" } },
        web: { search },
        channels: {},
      }),
    );
    globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      switch (url.pathname) {
        case "/v1/device/request":
          return Promise.resolve(
            Response.json({
              code: "FIXTURE-CODE",
              verification_url: "https://site.example.test/device",
              expires_in: 300,
            }),
          );
        case "/v1/device/poll":
          assertEquals(url.searchParams.get("code"), "FIXTURE-CODE");
          return Promise.resolve(
            Response.json({ status: "complete", key: license }),
          );
        case "/v1/license/validate":
          return Promise.resolve(Response.json({ valid: true }));
        default:
          throw new Error("Unexpected request");
      }
    };
    await setup.handle(
      { action: "setup_triggerfish_account", method: "device" },
      socket,
      () => true,
      (message) => replies.push(message),
    );
    assertEquals(replies.map((message) => message.type), [
      "setup_device_code",
      "setup_connected",
    ]);
    assertEquals(replies[0].code, "FIXTURE-CODE");
    const saved = loadConfig(path);
    assert(saved.ok);
    assertEquals(saved.value.web?.search, search);
  } finally {
    setup.close(socket);
    globalThis.fetch = fetcher;
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("checkout preserves a configured site deployment prefix", () => {
  const prior = Deno.env.get("TRIGGERFISH_SITE_URL");
  try {
    Deno.env.set(
      "TRIGGERFISH_SITE_URL",
      "https://site.example.test/a/b/?unused#anchor",
    );
    const url = new URL(
      triggerfishCheckoutUrl("https://gateway.example.test", "fixture", 1234),
    );
    assertEquals(url.pathname, "/a/b/setup/checkout");
    assertEquals(url.hash, "");
    assertEquals([...url.searchParams.keys()], ["flow_id", "port", "gateway"]);
  } finally {
    if (prior === undefined) Deno.env.delete("TRIGGERFISH_SITE_URL");
    else Deno.env.set("TRIGGERFISH_SITE_URL", prior);
  }
});
