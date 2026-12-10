/**
 * Config hot-reload tests.
 *
 * Tests the config watcher's callback registration and config loading.
 * Filesystem watching is tested with a real temp file.
 */

import {
  assert,
  assertEquals,
  assertExists,
  assertMatch,
  assertStrictEquals,
} from "@std/assert";
import { join } from "@std/path";
import {
  loadConfigWithSecrets,
  type TriggerFishConfig,
} from "../../src/core/config.ts";
import { createLogger } from "../../src/core/logger/mod.ts";
import { createMemorySecretStore } from "../../src/core/secrets/backends/memory_store.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { buildGitHubExecutor } from "../../src/gateway/startup/services/browser_init.ts";
import { startGatewayConfigReload } from "../../src/gateway/startup/services/config_reload.ts";
import { buildModelRegistry } from "../../src/gateway/startup/services/model_registry_build.ts";
import { createPluginRegistry } from "../../src/plugin/registry.ts";
import { createConfigWatcher } from "../../src/gateway/startup/services/config_watcher.ts";

Deno.test("onChange: registers and invokes callback on file change", async () => {
  const tmpFile = await Deno.makeTempFile({ suffix: ".yaml" });

  try {
    await Deno.writeTextFile(tmpFile, "key: value1\n");

    const watcher = createConfigWatcher(tmpFile, 50);
    const received: Record<string, unknown>[] = [];

    watcher.onChange((config) => {
      received.push(config);
    });

    watcher.start();

    // Wait for initial load
    await new Promise((r) => setTimeout(r, 100));

    // Modify the file
    await Deno.writeTextFile(tmpFile, "key: value2\nupdated: true\n");

    // Wait for debounce + reload
    await new Promise((r) => setTimeout(r, 800));

    watcher.stop();

    // Should have received at least one config change
    assertEquals(received.length >= 1, true);

    const lastConfig = received[received.length - 1];
    assertEquals(lastConfig.key, "value2");
    assertEquals(lastConfig.updated, true);
  } finally {
    try {
      await Deno.remove(tmpFile);
    } catch {
      // cleanup
    }
  }
});

Deno.test("onChange: unsubscribe stops callback", async () => {
  const tmpFile = await Deno.makeTempFile({ suffix: ".yaml" });

  try {
    await Deno.writeTextFile(tmpFile, "initial: true\n");

    const watcher = createConfigWatcher(tmpFile, 50);
    let callCount = 0;

    const unsub = watcher.onChange(() => {
      callCount++;
    });

    watcher.start();
    await new Promise((r) => setTimeout(r, 100));

    // Unsubscribe
    unsub();

    // Modify file — callback should NOT fire
    await Deno.writeTextFile(tmpFile, "modified: true\n");
    await new Promise((r) => setTimeout(r, 400));

    watcher.stop();

    // callCount should be 0 (unsubscribed before any file change)
    assertEquals(callCount, 0);
  } finally {
    try {
      await Deno.remove(tmpFile);
    } catch {
      // cleanup
    }
  }
});

Deno.test("getConfig: returns loaded config after start", async () => {
  const tmpFile = await Deno.makeTempFile({ suffix: ".yaml" });

  try {
    await Deno.writeTextFile(tmpFile, "name: triggerfish\nport: 8080\n");

    const watcher = createConfigWatcher(tmpFile, 50);
    watcher.start();

    // Wait for initial load
    await new Promise((r) => setTimeout(r, 200));

    const config = watcher.getConfig();
    assertExists(config);
    assertEquals(config.name, "triggerfish");
    assertEquals(config.port, 8080);

    watcher.stop();
  } finally {
    try {
      await Deno.remove(tmpFile);
    } catch {
      // cleanup
    }
  }
});

Deno.test("getConfig: returns undefined before start", () => {
  const watcher = createConfigWatcher("/nonexistent/config.yaml");
  assertEquals(watcher.getConfig(), undefined);
});

Deno.test("stop: is idempotent", () => {
  const watcher = createConfigWatcher("/nonexistent/config.yaml");
  watcher.stop();
  watcher.stop(); // should not throw
});

Deno.test("watcher keeps its accepted config across invalid saves and stale applications", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "config.yaml");
  let prepared = false;
  const resume = Promise.withResolvers<void>();
  const applied: unknown[] = [];
  const errors: string[] = [];
  const watcher = createConfigWatcher(path, {
    debounceMs: 10,
    onError: (phase) => errors.push(phase),
    async apply(config, current) {
      if (config.value === "slow") {
        prepared = true;
        await resume.promise;
      }
      if (!current()) return false;
      applied.push(config.value);
      return true;
    },
  });
  try {
    await Deno.writeTextFile(path, "value: original\n");
    watcher.start();
    await until(() => watcher.getConfig()?.value === "original");

    await replaceYaml(path, "invalid: [");
    await until(() => errors.includes("load"));
    assertEquals(watcher.getConfig()?.value, "original");

    await replaceYaml(path, "value: slow\n");
    await until(() => prepared);
    await replaceYaml(path, "value: latest\n");
    resume.resolve();
    await until(() => watcher.getConfig()?.value === "latest");
    assertEquals(applied, ["original", "latest"]);
  } finally {
    resume.resolve();
    watcher.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("watcher reopens after its stream closes and reads changes missed during recovery", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "config.yaml");
  const watchFs = Deno.watchFs;
  let stream: Deno.FsWatcher | undefined;
  let watchErrors = 0;
  const watcher = createConfigWatcher(path, {
    onError: (phase) => {
      if (phase === "watch") watchErrors++;
    },
  });
  try {
    Deno.watchFs = (...args) => stream = watchFs(...args);
    await replaceYaml(path, "value: initial");
    watcher.start();
    await until(() => watcher.getConfig()?.value === "initial");
    stream!.close();
    await until(() => watchErrors === 1);
    await replaceYaml(path, "value: recovered");
    await until(() => watcher.getConfig()?.value === "recovered");
    stream!.close();
    await until(() => watchErrors === 2);
    watcher.stop();
    // A pending retry cannot revive the stopped watcher.
    await replaceYaml(path, "value: stopped");
    await new Promise((resolve) => setTimeout(resolve, 700));
    assertEquals(watcher.getConfig()?.value, "recovered");
  } finally {
    watcher.stop();
    Deno.watchFs = watchFs;
    await Deno.remove(dir, { recursive: true });
  }
});

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for reload");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function replaceYaml(path: string, content: string) {
  const staged = path + ".staged";
  await Deno.writeTextFile(staged, content, { mode: 0o600 });
  await Deno.rename(staged, path);
}

Deno.test("gateway preserves valid YAML during hot reload, restart deferral and keychain recovery", async () => {
  const home = Deno.env.get("HOME");
  const dir = await Deno.makeTempDir();
  const path = join(dir, "triggerfish.yaml");
  const pluginDir = join(dir, ".triggerfish", "plugins", "sample");
  const registry = createPluginRegistry();
  const tools = new Map<string, ClassificationLevel>();
  const integrations = new Map<string, ClassificationLevel>();
  const keychain = createMemorySecretStore();
  const delayedLookup = Promise.withResolvers<void>();
  const finishLookup = Promise.withResolvers<void>();
  const initial = [
    "models:",
    "  primary:",
    "    provider: fixture",
    "    model: m",
    "  providers:",
    "    fixture:",
    "      model: m",
    "      package: openai-compatible",
    "      settings:",
    "        baseURL: http://127.0.0.1:9/v1",
    "channels: {}",
    "classification:",
    "  mode: personal",
    "",
  ].join("\n");
  const config: TriggerFishConfig = {
    models: {
      primary: { provider: "fixture", model: "m" },
      providers: {
        fixture: {
          model: "m",
          package: "openai-compatible",
          settings: { baseURL: "http://127.0.0.1:9/v1" },
        },
      },
    },
    channels: {},
    classification: { mode: "personal" },
  };
  const errors: string[] = [];
  const warnings: string[] = [];
  let logLevel = "normal";
  let stop: (() => void) | undefined;
  const pluginSettings = (settings: string) =>
    initial + "plugins:\n  sample:\n    enabled: true\n" + settings;
  try {
    Deno.env.set("HOME", dir);
    await Deno.mkdir(pluginDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginDir, "mod.ts"),
      `
      export const manifest = {
        name: "sample", version: "1.0", description: "Fixture",
        classification: "INTERNAL", trust: "sandboxed", declaredEndpoints: [],
      };
      export const toolDefinitions = [
        {name: "sample", description: "Fixture", parameters: {}},
      ];
      export function createExecutor({config}) {
        if (config.fail === true) throw new Error("candidate-private-value");
        return () => Promise.resolve(config.label);
      }
    `,
    );
    await keychain.setSecret("reload-fixture-label", "first");
    // An edit may arrive after bootstrap reads the original YAML but before
    // the watcher is listening.
    await Deno.writeTextFile(path, "models: [", { mode: 0o600 });
    const availability = {
      google: false,
      github: false,
      caldav: false,
      notion: false,
      x: false,
      obsidian: false,
      signal: false,
      telegram: false,
      discord: false,
      whatsapp: false,
    };
    stop = startGatewayConfigReload({
      baseDir: dir,
      config,
      configSource: initial,
      setLogLevel: (next) => logLevel = next,
      log: {
        ...createLogger("config-reload-test"),
        error: (message) => errors.push(message),
        warn: (message) => warnings.push(message),
      },
    }, {
      registry: buildModelRegistry(dir, config.models),
      pluginRegistry: registry,
      toolClassifications: tools,
      integrationClassifications: integrations,
      serviceAvailability: availability,
      keychain: {
        ...keychain,
        async getSecret(key) {
          if (key === "delayed-reload-fixture") {
            delayedLookup.resolve();
            await finishLookup.promise;
          }
          return await keychain.getSecret(key);
        },
      },
      state: {
        session: createSession({
          userId: "owner" as UserId,
          channelId: "test" as ChannelId,
        }),
        activeSecretPrompt: () => Promise.resolve(null),
        activeCredentialPrompt: () => Promise.resolve(null),
        activeConfirmPrompt: () => Promise.resolve(false),
      },
    });

    await until(() => errors.length === 1);
    assertEquals(await Deno.readTextFile(path), initial);
    assertEquals(await Deno.readTextFile(path + ".rejected"), "models: [");

    const working = pluginSettings(
      "    # Keep the original YAML and the keychain reference.\n" +
        "    label: secret:reload-fixture-label\n",
    );
    await replaceYaml(path, working);
    await until(() => !!registry.getPlugin("sample"));
    const first = registry.getPlugin("sample");
    assertExists(first);
    assertEquals(await first.executor("sample", {}), "first");
    assertEquals(tools.get("plugin_sample_"), "INTERNAL");

    const brokenPlugin = pluginSettings(
      "    label: second\n    fail: true\n    classification: RESTRICTED\n",
    ) + "logging:\n  level: debug\n";
    await replaceYaml(path, brokenPlugin);
    await until(() => errors.length === 2);
    assertEquals(await Deno.readTextFile(path), working);
    assertEquals(await Deno.readTextFile(path + ".rejected"), brokenPlugin);
    if (Deno.build.os !== "windows") {
      assertEquals((await Deno.stat(path + ".rejected")).mode! & 0o777, 0o600);
    }
    assertEquals((await loadConfigWithSecrets(path, keychain)).ok, true);
    assertStrictEquals(registry.getPlugin("sample"), first);
    assertEquals(await first.executor("sample", {}), "first");
    assertEquals(tools.get("plugin_sample_"), "INTERNAL");
    assertEquals(logLevel, "normal");
    assertEquals(errors.join("").includes("candidate-private-value"), false);

    const brokenSecret = pluginSettings("    label: secret:missing\n");
    await replaceYaml(path, brokenSecret);
    await until(() =>
      warnings.some((message) => message.includes("secret lookup"))
    );
    assertEquals(await Deno.readTextFile(path), brokenSecret);
    assertEquals(await Deno.readTextFile(path + ".rejected"), brokenPlugin);
    assertStrictEquals(registry.getPlugin("sample"), first);
    await keychain.setSecret("missing", "keychain-recovered");
    await until(() => registry.getPlugin("sample") !== first);
    const recovered = registry.getPlugin("sample");
    assertExists(recovered);
    assertEquals(await recovered.executor("sample", {}), "keychain-recovered");

    const startupOnly = pluginSettings("    label: second\n") +
      "owner_context_compaction: true\n";
    await replaceYaml(path, startupOnly);
    // The live plugin change applies; the startup-only setting waits.
    await until(() => registry.getPlugin("sample") !== recovered);
    await until(() =>
      warnings.some((message) => message.includes("until a restart"))
    );
    assertEquals(await Deno.readTextFile(path), startupOnly);
    const live = registry.getPlugin("sample");
    assertExists(live);
    assertEquals(await live.executor("sample", {}), "second");
    assertEquals(config.owner_context_compaction, undefined);

    const malformed = "channels: [";
    await replaceYaml(path, malformed);
    await until(() => errors.length === 3);
    assertEquals(await Deno.readTextFile(path), startupOnly);
    assertEquals(await Deno.readTextFile(path + ".rejected"), malformed);
    assertStrictEquals(registry.getPlugin("sample"), live);

    await replaceYaml(
      path,
      pluginSettings("    label: secret:delayed-reload-fixture\n"),
    );
    let resolving = false;
    void delayedLookup.promise.then(() => resolving = true);
    await until(() => resolving);
    const latest = pluginSettings(
      "    label: second\n    classification: RESTRICTED\n",
    );
    await replaceYaml(path, latest);
    finishLookup.resolve();
    await until(() => registry.getPlugin("sample") !== live);
    assertEquals(await Deno.readTextFile(path), latest);
    assertEquals(await Deno.readTextFile(path + ".rejected"), malformed);
    assertEquals(
      await registry.getPlugin("sample")?.executor("sample", {}),
      "second",
    );
    assertEquals(integrations.get("plugin_sample_"), "RESTRICTED");

    await replaceYaml(path, initial);
    await until(() => !registry.getPlugin("sample"));
    assertEquals(tools.has("plugin_sample_"), false);
    assertEquals(integrations.has("plugin_sample_"), false);

    const generation = initial.replace(
      "channels: {}",
      [
        "  image_generation:",
        "    model: image-fixture",
        "    endpoint: http://127.0.0.1:8091/v1/images/generations",
        "    apiKey: secret:reload-fixture-label",
        "  mesh_generation:",
        "    protocol: glb",
        "    model: mesh-fixture",
        "    endpoint: http://127.0.0.1:8092/mesh",
        "channels: {}",
      ].join("\n"),
    );
    await replaceYaml(path, generation);
    await until(() =>
      config.models.image_generation?.model === "image-fixture"
    );
    assertEquals(config.models.image_generation?.apiKey, "first");
    assertEquals(config.models.mesh_generation?.model, "mesh-fixture");

    await replaceYaml(
      path,
      generation.replace("127.0.0.1:8092", "192.0.2.1:8092"),
    );
    await until(() => errors.length === 4);
    assertEquals(await Deno.readTextFile(path), generation);
    assert(config.models.mesh_generation?.protocol === "glb");
    assertEquals(
      config.models.mesh_generation.endpoint,
      "http://127.0.0.1:8092/mesh",
    );
  } finally {
    finishLookup.resolve();
    stop?.();
    for (const plugin of registry.getAllPlugins()) plugin.dispose?.();
    if (home === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", home);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("GitHub executor reads the current keychain token for each GitHub call", async () => {
  const keychain = createMemorySecretStore();
  const tokens: string[] = [];
  const getSecret = async (name: string) => {
    const result = await keychain.getSecret(name);
    if (result.ok) tokens.push(result.value);
    return result;
  };
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "test" as ChannelId,
  });
  const { executor } = buildGitHubExecutor(
    {
      models: { primary: { provider: "triggerfish" }, providers: {} },
      channels: {},
      classification: { mode: "personal" },
    },
    () => session,
    { keychain: { ...keychain, getSecret } },
  );
  await keychain.setSecret("github-pat", "original");
  assertEquals(await executor("session_status", {}), null);
  await executor("github_repos", {});
  await keychain.setSecret("github-pat", "rotated");
  await executor("github_repos", {});
  await keychain.deleteSecret("github-pat");
  assertMatch(await executor("github_repos", {}) ?? "", /not configured/);
  assertEquals(tokens, ["original", "rotated"]);
});
