/**
 * Models hot reload: every change to `models` in triggerfish.yaml applies
 * to the running gateway at the next turn, without a restart.
 *
 * Drives the real config watcher (`startGatewayConfigReload`) against a temp
 * YAML file and a provider registry built through the startup path. Turns
 * take a registry snapshot when they start (`snapshotForTurn`), so a turn in
 * flight keeps its provider while the next turn uses the new configuration.
 */

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { stringify } from "@std/yaml";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { createLogger } from "../../src/core/logger/mod.ts";
import { createMemorySecretStore } from "../../src/core/secrets/backends/memory_store.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import type { LlmProviderRegistry } from "../../src/core/types/llm.ts";
import { startGatewayConfigReload } from "../../src/gateway/startup/services/config_reload.ts";
import { buildModelRegistry } from "../../src/gateway/startup/services/model_registry_build.ts";
import {
  createPendingRestartSections,
  type PendingRestartSections,
} from "../../src/gateway/startup/services/config_reload_sections.ts";
import {
  createPolicyEngine,
  type PolicyEngine,
} from "../../src/core/policy/engine.ts";
import { listSelectableModelProfiles } from "../../src/core/model_profile_selection.ts";
import { installToolApprovalRules } from "../../src/gateway/startup/infra/tool_approval_reload.ts";
import { createPluginRegistry } from "../../src/plugin/registry.ts";

const MESSAGES = [{ role: "user" as const, content: "hi" }];

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for reload");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function replaceYaml(path: string, config: Record<string, unknown>) {
  const staged = path + ".staged";
  await Deno.writeTextFile(staged, stringify(config), { mode: 0o600 });
  await Deno.rename(staged, path);
}

function vllm(port: number, model: string, catalog = true) {
  return {
    model,
    ...(catalog && { catalogProvider: "vllm" }),
    settings: { baseURL: `http://127.0.0.1:${port}/v1` },
  };
}

function modelsConfig(
  providers: Record<string, unknown>,
  primary: { provider: string; model: string },
  extra: Record<string, unknown> = {},
) {
  return {
    models: { primary, providers, ...extra },
    channels: {},
    classification: { mode: "personal" },
  };
}

/**
 * Chat-completion server fake that records request origins. The first
 * request to :8000 (the in-flight turn) waits for `hold`.
 */
function fakeModels(requests: string[], hold?: Promise<void>): typeof fetch {
  let held = false;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push(url.host);
    if (hold && url.port === "8000" && !held) {
      held = true;
      await hold;
    }
    return Response.json({
      id: "fixture",
      object: "chat.completion",
      created: 1,
      model: "fixture",
      choices: [{
        index: 0,
        message: { role: "assistant", content: url.port },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  };
}

/** No optional services are available in these tests. */
const NO_SERVICES = {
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

/** Main session state with prompts that never approve anything. */
function ownerState() {
  return {
    session: createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    }),
    activeSecretPrompt: () => Promise.resolve(null),
    activeCredentialPrompt: () => Promise.resolve(null),
    activeConfirmPrompt: () => Promise.resolve(false),
  };
}

interface Harness {
  readonly path: string;
  readonly registry: LlmProviderRegistry;
  readonly config: TriggerFishConfig;
  readonly infos: { message: string; fields?: Record<string, unknown> }[];
  readonly warnings: { message: string; fields?: Record<string, unknown> }[];
  readonly errors: string[];
  readonly pendingRestart: PendingRestartSections;
}

/** Reload context parts a test adds to the default harness. */
interface ReloadExtras {
  readonly policyEngines?: readonly PolicyEngine[];
  /** The running configuration, written to disk at start. */
  readonly initial?: Record<string, unknown>;
}

const INITIAL = modelsConfig(
  { vllm: vllm(8000, "model-a", false) },
  { provider: "vllm", model: "model-a" },
);

async function withReload(
  run: (harness: Harness) => Promise<void>,
  { initial = INITIAL, ...extras }: ReloadExtras = {},
) {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "triggerfish.yaml");
  const config = structuredClone(initial) as unknown as TriggerFishConfig;
  const registry = buildModelRegistry(dir, config.models);
  const infos: Harness["infos"] = [];
  const warnings: Harness["warnings"] = [];
  const errors: string[] = [];
  const pendingRestart = createPendingRestartSections();
  await Deno.writeTextFile(path, stringify(initial), { mode: 0o600 });
  const stop = startGatewayConfigReload({
    baseDir: dir,
    config,
    configSource: stringify(initial),
    log: {
      ...createLogger("config-reload-models-test"),
      info: (message, fields) => infos.push({ message, fields }),
      warn: (message, fields) => warnings.push({ message, fields }),
      error: (message) => errors.push(message),
    },
  }, {
    registry,
    ...extras,
    pendingRestart,
    pluginRegistry: createPluginRegistry(),
    toolClassifications: new Map(),
    integrationClassifications: new Map(),
    serviceAvailability: NO_SERVICES,
    keychain: createMemorySecretStore(),
    state: ownerState(),
  });
  try {
    await run({
      path,
      registry,
      config,
      infos,
      warnings,
      errors,
      pendingRestart,
    });
  } finally {
    stop();
    await Deno.remove(dir, { recursive: true });
  }
}

/** The text the model at the turn's default route answers with (its port). */
async function answerOf(registry: LlmProviderRegistry): Promise<string> {
  const turn = registry.snapshotForTurn?.() ?? registry;
  const result = await turn.getDefault()!.complete(MESSAGES, [], {});
  return result.content;
}

Deno.test("models hot reload: baseURL, new and removed connections, primary and classification map apply at the next turn", async () => {
  const previousFetch = globalThis.fetch;
  const requests: string[] = [];
  const release = Promise.withResolvers<void>();
  globalThis.fetch = fakeModels(requests, release.promise);
  try {
    await withReload(async ({ path, registry, config, infos }) => {
      // A turn already in flight on :8000 when the baseURL changes.
      const inFlightTurn = registry.snapshotForTurn!();
      const inFlight = inFlightTurn.getDefault()!.complete(MESSAGES, [], {});
      await until(() => requests.length === 1);

      const moved = modelsConfig(
        { vllm: vllm(8001, "model-a", false) },
        { provider: "vllm", model: "model-a" },
      );
      await replaceYaml(path, moved);
      await until(() =>
        config.models.providers.vllm.settings?.baseURL ===
          "http://127.0.0.1:8001/v1"
      );
      assertEquals(await answerOf(registry), "8001");
      release.resolve();
      assertEquals((await inFlight).content, "8000");
      // Later model calls of the same in-flight turn stay on its snapshot.
      const sameTurn = await inFlightTurn.getDefault()!.complete(
        MESSAGES,
        [],
        {},
      );
      assertEquals(sameTurn.content, "8000");

      const added = modelsConfig(
        { vllm: vllm(8001, "model-a", false), second: vllm(8002, "model-b") },
        { provider: "second", model: "model-b" },
      );
      await replaceYaml(path, added);
      await until(() => registry.getDefault()?.name === "second");
      assertEquals(await answerOf(registry), "8002");

      const routed = modelsConfig(
        added.models.providers,
        added.models.primary,
        {
          classification_models: {
            CONFIDENTIAL: { provider: "vllm", model: "model-a" },
          },
        },
      );
      await replaceYaml(path, routed);
      await until(() =>
        registry.getForClassification("CONFIDENTIAL")?.name === "vllm"
      );
      assertEquals(registry.getForClassification("PUBLIC")?.name, "second");

      const removed = modelsConfig(
        { second: vllm(8002, "model-b") },
        { provider: "second", model: "model-b" },
      );
      await replaceYaml(path, removed);
      await until(() => registry.get("vllm") === undefined);
      assertEquals(
        registry.getForClassification("CONFIDENTIAL")?.name,
        "second",
      );
      assertEquals(await answerOf(registry), "8002");

      const logged = infos.filter(({ fields }) => fields?.section === "models");
      assertEquals(logged.map(({ fields }) => fields?.added), [
        [],
        ["second"],
        [],
        [],
      ]);
      assertEquals(logged.at(-1)?.fields?.removed, ["vllm"]);
      assertEquals(logged[0].fields?.changed, ["vllm"]);
    });
  } finally {
    release.resolve();
    globalThis.fetch = previousFetch;
  }
});

Deno.test("models hot reload: an invalid models section rolls back and keeps the active models", async () => {
  await withReload(async ({ path, registry, config, warnings, errors }) => {
    const before = await Deno.readTextFile(path);
    const active = registry.getDefault();
    const invalid = modelsConfig(
      { vllm: vllm(8000, "model-a", false) },
      { provider: "vllm", model: "model-a" },
      {
        classification_models: {
          RESTRICTED: { provider: "missing", model: "model-z" },
        },
      },
    );
    await replaceYaml(path, invalid);
    await until(() => errors.length === 1);
    assertEquals(await Deno.readTextFile(path), before);
    assert(registry.getDefault() === active);
    assertEquals(config.models.classification_models, undefined);
    const reason = warnings.find(({ fields }) => fields?.section === "models");
    assertEquals(
      reason?.fields?.reason,
      "A configured provider is required for RESTRICTED.",
    );
  });
});

Deno.test("hot reload: a pending startup-only change does not hold back baseURL, debug or tool_approval edits", async () => {
  const engine = createPolicyEngine();
  installToolApprovalRules(engine, undefined);
  const decision = (tool: string) =>
    engine.evaluate("PRE_TOOL_CALL", { tool_name: tool }).action;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fakeModels([]);
  try {
    await withReload(async (harness) => {
      const { path, registry, config, warnings, pendingRestart } = harness;
      const pendingOnly = { ...INITIAL, owner_context_compaction: true };
      await replaceYaml(path, pendingOnly);
      await until(() => pendingRestart.list().length === 1);
      assertEquals(
        pendingRestart.list()[0].section,
        "owner_context_compaction",
      );
      const edited = {
        ...modelsConfig(
          { vllm: vllm(8001, "model-a", false) },
          { provider: "vllm", model: "model-a" },
        ),
        owner_context_compaction: true,
        debug: true,
        tool_approval: ["run_command"],
      };
      await replaceYaml(path, edited);
      await until(() => decision("run_command") === "REQUIRE_APPROVAL");
      assertEquals(
        config.models.providers.vllm.settings?.baseURL,
        "http://127.0.0.1:8001/v1",
      );
      assertEquals(await answerOf(registry), "8001");
      assertEquals(config.debug, true);
      assertEquals(config.tool_approval, ["run_command"]);
      // The startup-only setting keeps its running value and stays pending.
      assertEquals(config.owner_context_compaction, undefined);
      assertEquals(
        pendingRestart.list().map(({ section }) => section),
        ["owner_context_compaction"],
      );
      const warning = warnings.findLast(({ message }) =>
        message.includes("until a restart")
      );
      assertEquals(warning?.fields?.sections, ["owner_context_compaction"]);
      // Reverting the startup-only setting clears the pending record.
      const { owner_context_compaction: _pending, ...reverted } = edited;
      await replaceYaml(path, reverted);
      await until(() => pendingRestart.list().length === 0);
    }, { policyEngines: [engine] });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("tool_approval hot reload: approval rules change in every engine in the reload context", async () => {
  const engines = [createPolicyEngine(), createPolicyEngine()];
  for (const engine of engines) installToolApprovalRules(engine, undefined);
  const decisions = (tool: string) =>
    engines.map((engine) =>
      engine.evaluate("PRE_TOOL_CALL", { tool_name: tool }).action
    );
  await withReload(async ({ path, config, infos }) => {
    assertEquals(decisions("web_fetch"), ["ALLOW", "ALLOW"]);
    await replaceYaml(path, { ...INITIAL, tool_approval: ["web_fetch"] });
    await until(() =>
      decisions("web_fetch").every((action) => action === "REQUIRE_APPROVAL")
    );
    assertEquals(config.tool_approval, ["web_fetch"]);
    assert(infos.some(({ fields }) => fields?.section === "tool_approval"));
    await replaceYaml(path, { ...INITIAL, tool_approval: ["run_command"] });
    await until(() =>
      decisions("run_command").every((action) => action === "REQUIRE_APPROVAL")
    );
    assertEquals(decisions("web_fetch"), ["ALLOW", "ALLOW"]);
  }, { policyEngines: engines });
});

Deno.test("models hot reload: without a live provider registry the models section is not reported as reloaded", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "triggerfish.yaml");
  const config = structuredClone(INITIAL) as unknown as TriggerFishConfig;
  const infos: Harness["infos"] = [];
  const warnings: Harness["warnings"] = [];
  await Deno.writeTextFile(path, stringify(INITIAL), { mode: 0o600 });
  const stop = startGatewayConfigReload({
    baseDir: dir,
    config,
    configSource: stringify(INITIAL),
    log: {
      ...createLogger("config-reload-models-test"),
      info: (message, fields) => infos.push({ message, fields }),
      warn: (message, fields) => warnings.push({ message, fields }),
    },
  }, {
    pluginRegistry: createPluginRegistry(),
    toolClassifications: new Map(),
    integrationClassifications: new Map(),
    serviceAvailability: NO_SERVICES,
    keychain: createMemorySecretStore(),
    state: ownerState(),
  });
  try {
    await replaceYaml(path, {
      ...modelsConfig(
        { vllm: vllm(8001, "model-a", false) },
        { provider: "vllm", model: "model-a" },
      ),
      debug: true,
    });
    await until(() => config.debug === true);
    assert(!infos.some(({ fields }) => fields?.section === "models"));
    assert(
      warnings.some(({ message }) =>
        message.includes("no live provider registry")
      ),
    );
    assertEquals(
      config.models.providers.vllm.settings?.baseURL,
      "http://127.0.0.1:8000/v1",
    );
  } finally {
    stop();
    await Deno.remove(dir, { recursive: true });
  }
});

/** Two connections, both on the reviewed PUBLIC route allowlist. */
const REVIEWED = modelsConfig(
  { a: vllm(8000, "model-a", false), b: vllm(8001, "model-b", false) },
  { provider: "a", model: "model-a" },
  { live_route_allowlists: { PUBLIC: ["a", "b"] } },
);

/** REVIEWED with `b` removed from the providers and the allowlist. */
function withoutB(extra: Record<string, unknown> = {}) {
  return modelsConfig(
    { a: vllm(8002, "model-a", false) },
    { provider: "a", model: "model-a" },
    { live_route_allowlists: { PUBLIC: ["a"] }, ...extra },
  );
}

Deno.test("models hot reload: removing an allowlisted provider with its allowlist entry keeps the file and holds the provider until restart", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fakeModels([]);
  try {
    await withReload(async (harness) => {
      const { path, registry, config, warnings, errors, pendingRestart } =
        harness;
      const edited = withoutB();
      await replaceYaml(path, edited);
      await until(() =>
        config.models.providers.a?.settings?.baseURL ===
          "http://127.0.0.1:8002/v1"
      );
      // The owner's edit stays on disk for the next restart.
      assertEquals(await Deno.readTextFile(path), stringify(edited));
      assertEquals(errors, []);
      // The other models change is live.
      assertEquals(await answerOf(registry), "8002");
      // `b` stays usable on the running allowlisted route until restart.
      const turn = registry.snapshotForTurn?.() ?? registry;
      const allowlists = config.models.live_route_allowlists;
      assertEquals(allowlists, { PUBLIC: ["a", "b"] });
      assertEquals(
        listSelectableModelProfiles(turn, "PUBLIC", allowlists).map((
          { provider },
        ) => provider),
        ["a", "b"],
      );
      const held = await turn.get("b")!.complete(MESSAGES, [], {});
      assertEquals(held.content, "8001");
      assertEquals(
        pendingRestart.list().map(({ section }) => section),
        ["models.live_route_allowlists", "models.providers.b"],
      );
      const warning = warnings.findLast(({ message }) =>
        message.includes("until a restart")
      );
      assertEquals(warning?.fields?.sections, [
        "models.live_route_allowlists",
        "models.providers.b",
      ]);
      const reasons = warning?.fields?.reasons as string[];
      assert(
        reasons.some((reason) =>
          reason.startsWith("models.providers.b: ") &&
          reason.includes("live_route_allowlists")
        ),
      );
    }, { initial: REVIEWED });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

Deno.test("models hot reload: invalid configs still roll back while an allowlisted provider is removed", async () => {
  await withReload(async (harness) => {
    const { path, registry, config, warnings, errors } = harness;
    const before = await Deno.readTextFile(path);
    const active = registry.getDefault();
    const rejectedWith = async (candidate: string, count: number) => {
      await Deno.writeTextFile(path + ".staged", candidate, { mode: 0o600 });
      await Deno.rename(path + ".staged", path);
      await until(() => errors.length === count);
      assertEquals(await Deno.readTextFile(path), before);
      assert(registry.getDefault() === active);
      assertEquals(
        config.models.providers.a?.settings?.baseURL,
        "http://127.0.0.1:8000/v1",
      );
      assert(registry.get("b") !== undefined);
      return warnings.findLast(({ fields }) => fields?.section === "models")
        ?.fields?.reason;
    };
    // A RESTRICTED route to a provider that is neither defined nor held back.
    const routed = withoutB({
      classification_models: {
        RESTRICTED: { provider: "missing", model: "model-z" },
      },
    });
    assertEquals(
      await rejectedWith(stringify(routed), 1),
      "A configured provider is required for RESTRICTED.",
    );
    // The candidate's own allowlist still names the provider it removes.
    const dangling = modelsConfig(
      { a: vllm(8002, "model-a", false) },
      { provider: "a", model: "model-a" },
      { live_route_allowlists: { PUBLIC: ["a", "b"] } },
    );
    assertEquals(
      await rejectedWith(stringify(dangling), 2),
      "Reviewed model provider is missing: b",
    );
    // Malformed YAML.
    await rejectedWith("models: [", 3);
  }, { initial: REVIEWED });
});

Deno.test("models hot reload: a removed provider is not held back for the candidate's own references", async () => {
  await withReload(async (harness) => {
    const { path, registry, config, warnings, errors } = harness;
    const before = await Deno.readTextFile(path);
    const active = registry.getDefault();
    const rejectedWith = async (candidate: unknown, count: number) => {
      await replaceYaml(path, candidate as Record<string, unknown>);
      await until(() => errors.length === count);
      assertEquals(await Deno.readTextFile(path), before);
      assert(registry.getDefault() === active);
      assertEquals(config.models.primary, { provider: "a", model: "model-a" });
      assertEquals(config.models.classification_models, undefined);
      assertEquals(
        config.models.providers.a?.settings?.baseURL,
        "http://127.0.0.1:8000/v1",
      );
      return warnings.findLast(({ fields }) => fields?.section === "models")
        ?.fields?.reason;
    };
    // The removed provider as the new primary.
    const primary = withoutB();
    primary.models.primary = { provider: "b", model: "model-b" };
    assertEquals(
      await rejectedWith(primary, 1),
      "A configured default model is required.",
    );
    // A RESTRICTED route to the removed provider.
    const routed = withoutB({
      classification_models: {
        RESTRICTED: { provider: "b", model: "model-b" },
      },
    });
    assertEquals(
      await rejectedWith(routed, 2),
      "A configured provider is required for RESTRICTED.",
    );
    // The removed provider as the public compaction model.
    const compaction = withoutB({
      public_compaction_model: { provider: "b", model: "model-b" },
    });
    assertEquals(
      await rejectedWith(compaction, 3),
      "The public compaction model must be a configured model.",
    );
  }, { initial: REVIEWED });
});
