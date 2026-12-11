/**
 * Trusted (in-process) plugins reload in place: a changed entry re-imports
 * the module, the replacement is swapped in at commit, a call already
 * running finishes on the old module, and an invalid entry is rejected
 * without touching the running plugin.
 */

import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { join } from "@std/path";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import { preparePluginChanges } from "../../src/gateway/startup/tools/tool_infra_plugins.ts";
import { createPluginRegistry } from "../../src/plugin/registry.ts";

type Plugins = TriggerFishConfig["plugins"];

function moduleSource(version: string): string {
  return `
export const manifest = {
  name: "trusty", version: "1.0", description: "Fixture",
  classification: "INTERNAL", trust: "trusted", declaredEndpoints: [],
};
export const toolDefinitions = [
  { name: "echo", description: "Fixture", parameters: {} },
];
export function createExecutor({ config }) {
  return async (_name, input) => {
    if (input.wait) await new Promise((r) => setTimeout(r, 50));
    return "${version}:" + config.label;
  };
}
`;
}

async function withPluginHome(
  body: (pluginDir: string) => Promise<void>,
): Promise<void> {
  const home = Deno.env.get("HOME");
  const dir = await Deno.makeTempDir();
  const pluginDir = join(dir, ".triggerfish", "plugins", "trusty");
  try {
    Deno.env.set("HOME", dir);
    await Deno.mkdir(pluginDir, { recursive: true });
    await Deno.writeTextFile(join(pluginDir, "mod.ts"), moduleSource("v1"));
    await body(pluginDir);
  } finally {
    if (home === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", home);
    await Deno.remove(dir, { recursive: true });
  }
}

const taint = (): ClassificationLevel => "PUBLIC";

function trusted(label: string, classification = "INTERNAL"): Plugins {
  return {
    trusty: { enabled: true, trust: "trusted", classification, label },
  } as Plugins;
}

Deno.test({
  name:
    "trusted plugin reload: a changed entry re-imports the module in place; a running call finishes on the old module; a tightened classification applies to the next call",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withPluginHome(async (pluginDir) => {
      const registry = createPluginRegistry();
      const tools = new Map<string, ClassificationLevel>();
      const integrations = new Map<string, ClassificationLevel>();
      (await preparePluginChanges(undefined, trusted("a"), taint)).commit(
        registry,
        tools,
        integrations,
      );
      const first = registry.getPlugin("trusty");
      assertExists(first);
      assertEquals(await first.executor("echo", {}), "v1:a");
      const running = first.executor("echo", { wait: true });

      await Deno.writeTextFile(join(pluginDir, "mod.ts"), moduleSource("v2"));
      const staged = await preparePluginChanges(
        trusted("a"),
        trusted("b", "CONFIDENTIAL"),
        taint,
      );
      assertStrictEquals(registry.getPlugin("trusty"), first);
      staged.commit(registry, tools, integrations);

      assertEquals(await running, "v1:a");
      assertEquals(
        await registry.getPlugin("trusty")?.executor("echo", {}),
        "v2:b",
      );
      assertEquals(tools.get("plugin_trusty_"), "CONFIDENTIAL");
      assertEquals(integrations.get("plugin_trusty_"), "CONFIDENTIAL");
    });
  },
});

Deno.test({
  name:
    "trusted plugin reload: an invalid entry is rejected and the running plugin stays; an unchanged entry is not reloaded",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withPluginHome(async () => {
      const registry = createPluginRegistry();
      const tools = new Map<string, ClassificationLevel>();
      (await preparePluginChanges(undefined, trusted("a"), taint)).commit(
        registry,
        tools,
        new Map(),
      );
      const first = registry.getPlugin("trusty");
      await assertRejects(
        () => preparePluginChanges(trusted("a"), trusted("a", "OPEN"), taint),
        Error,
        "Invalid plugin configuration",
      );
      assertStrictEquals(registry.getPlugin("trusty"), first);
      assertEquals(tools.get("plugin_trusty_"), "INTERNAL");
      const unchanged = await preparePluginChanges(
        trusted("a"),
        trusted("a"),
        taint,
      );
      unchanged.commit(registry, tools, new Map());
      assertStrictEquals(registry.getPlugin("trusty"), first);
    });
  },
});

Deno.test("trusted plugin reload: the built-in obsidian integration is never loaded as a plugin", async () => {
  const staged = await preparePluginChanges(
    undefined,
    { obsidian: { enabled: true, vaultPath: "/v" } } as unknown as Plugins,
    taint,
  );
  const registry = createPluginRegistry();
  staged.commit(registry, new Map(), new Map());
  assertEquals(registry.getPlugin("obsidian"), undefined);
});
