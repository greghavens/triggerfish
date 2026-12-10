/**
 * `models.live_route_allowlists` follows the live configuration: reviewed
 * route wrappers and the approval advisor read it at each turn, so a
 * narrowed allowlist applies to the next turn while a pinned turn keeps its
 * route.
 */

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { enableLiveProviderRoutes } from "../../src/agent/providers/live_routes.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import {
  listSelectableModelProfiles,
  selectedModelProvider,
} from "../../src/core/model_profile_selection.ts";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";

function configWith(allowlists?: Record<string, string[]>): TriggerFishConfig {
  return {
    models: {
      primary: { provider: "first", model: "first" },
      providers: {},
      ...(allowlists && { live_route_allowlists: allowlists }),
    },
    channels: {},
    classification: { mode: "personal" },
  } as unknown as TriggerFishConfig;
}

function registryOf(names: readonly string[]) {
  const registry = createProviderRegistry();
  for (const name of names) {
    registry.register({
      name,
      model: name,
      supportsStreaming: false,
      complete: () =>
        Promise.resolve({
          content: name,
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
    });
  }
  registry.setDefault("first");
  return registry;
}

const log = { warn: () => {}, error: () => {} };

async function routeFile(dir: string, provider: string): Promise<void> {
  await Deno.mkdir(join(dir, "data"), { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(
    join(dir, "data", "model-routes.json"),
    JSON.stringify({ INTERNAL: { provider, model: provider } }),
    { mode: 0o600 },
  );
}

Deno.test("live route allowlists: a narrowed allowlist applies to the next turn; a pinned turn keeps its route", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await routeFile(dir, "second");
    const config = configWith({ INTERNAL: ["first", "second"] });
    const base = registryOf(["first", "second"]);
    const routes = enableLiveProviderRoutes(
      base,
      dir,
      () => config.models.live_route_allowlists,
    );
    const pinned = routes.snapshotForTurn!();
    assertEquals(pinned.getForClassification("INTERNAL")?.name, "second");
    await publishConfig(config, configWith({ INTERNAL: ["first"] }), { log });
    assertEquals(pinned.getForClassification("INTERNAL")?.name, "second");
    // The selected route is no longer reviewed: the next turn refuses it.
    assertThrows(() => routes.snapshotForTurn!(), Error, "unavailable");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("live route allowlists: removing the allowlists returns turns to the registry's own routes", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await routeFile(dir, "second");
    const config = configWith({ INTERNAL: ["first", "second"] });
    const routes = enableLiveProviderRoutes(
      registryOf(["first", "second"]),
      dir,
      () => config.models.live_route_allowlists,
    );
    await publishConfig(config, configWith(), { log });
    const turn = routes.snapshotForTurn!();
    assertEquals(turn.modelRouteIdentity, undefined);
    assertEquals(turn.getDefault()?.name, "first");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("live route allowlists: profile selection and reviewed provider checks read the live allowlist", async () => {
  const config = configWith({ INTERNAL: ["first", "second"] });
  const registry = registryOf(["first", "second"]);
  const live = () => config.models.live_route_allowlists;
  const profile = { provider: "second", model: "second" };
  assertEquals(
    selectedModelProvider(registry, profile, "INTERNAL", live)?.name,
    "second",
  );
  await publishConfig(config, configWith({ INTERNAL: ["first"] }), { log });
  assertEquals(
    selectedModelProvider(registry, profile, "INTERNAL", live),
    undefined,
  );
  assertEquals(
    listSelectableModelProfiles(registry, "INTERNAL", live).map((p) =>
      p.provider
    ),
    ["first"],
  );
});
