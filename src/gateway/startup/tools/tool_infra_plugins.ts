/**
 * Plugin initialization for the tool infrastructure.
 *
 * Scans the plugins directory, filters by config-enabled plugins,
 * enforces trust levels, creates executors, and registers them.
 * Only config-enabled plugins are ever imported; plugins without
 * config-granted trust load and execute inside a restricted worker.
 *
 * @module
 */

import { resolvePluginsRoot } from "../../../plugin/loader.ts";
import { join } from "@std/path";
import { isDeepStrictEqual } from "node:util";
import { isRealPathWithinJail } from "../../../core/security/path_jail.ts";
import { pluginClassification } from "../../../plugin/registry.ts";
import { createLogger } from "../../../core/logger/logger.ts";
import {
  type ClassificationLevel,
  parseClassification,
} from "../../../core/types/classification.ts";
import type { RegisteredPlugin } from "../../../plugin/types.ts";
import type {
  PluginConfigEntry,
  TriggerFishConfig,
} from "../../../core/config_types.ts";
import {
  acquirePluginExecutor,
  createPluginRegistry,
  namespaceToolDefinitions,
  scanPluginDirectory,
  scanPluginsDirectory,
} from "../../../plugin/mod.ts";
import type { PluginContext, PluginRegistry } from "../../../plugin/mod.ts";

const pluginLog = createLogger("plugin-init");

/**
 * Initialize dynamically loaded plugins from `~/.triggerfish/plugins/`.
 *
 * Scans the plugins directory, filters by config-enabled plugins,
 * enforces trust levels, creates executors, and registers them.
 */
export async function initializePlugins(
  config: TriggerFishConfig,
  getSessionTaint: () => ClassificationLevel,
  toolClassifications: Map<string, ClassificationLevel>,
  integrationClassifications: Map<string, ClassificationLevel>,
): Promise<PluginRegistry> {
  const registry = createPluginRegistry();
  const pluginsDir = resolvePluginsRoot();

  const names = await scanPluginsDirectory(pluginsDir);
  const pluginsConfig = (config.plugins ?? {}) as Record<
    string,
    PluginConfigEntry | undefined
  >;

  for (const name of names) {
    const pluginCfg = Object.hasOwn(pluginsConfig, name)
      ? pluginsConfig[name]
      : undefined;
    if (!pluginCfg?.enabled) {
      pluginLog.info("Plugin skipped: not enabled in config", {
        operation: "initializePlugins",
        plugin: name,
      });
      continue;
    }
    const plugin = await loadConfiguredPlugin(
      name,
      join(pluginsDir, name),
      pluginCfg,
      getSessionTaint,
    );
    if (plugin) {
      registry.registerPlugin(plugin);
      const prefix = `plugin_${name}_`;
      toolClassifications.set(prefix, plugin.classification);
      integrationClassifications.set(prefix, plugin.classification);
    }
  }
  return registry;
}

/**
 * Stage changed plugins and keep existing workers alive until commit.
 * Sandboxed plugins load in a fresh restricted worker; trusted plugins are
 * re-imported in the host (cache-busted) and replace the running module at
 * commit. Obsidian is a built-in integration, rebuilt by its own subscriber,
 * so it is never loaded here.
 */
export async function preparePluginChanges(
  previous: TriggerFishConfig["plugins"],
  next: TriggerFishConfig["plugins"],
  getSessionTaint: () => ClassificationLevel,
) {
  const names = new Set([
    ...Object.keys(previous ?? {}),
    ...Object.keys(next ?? {}),
  ]);
  const changed = [...names].filter((name) =>
    name !== "obsidian" && !isDeepStrictEqual(previous?.[name], next?.[name])
  );
  const replacements = new Map<
    string,
    RegisteredPlugin & { classification: ClassificationLevel }
  >();
  const dispose = () => {
    for (const plugin of replacements.values()) plugin.dispose?.();
    replacements.clear();
  };
  let publishLogs = false;
  try {
    for (const name of changed) {
      const entry = next?.[name];
      if (!/^[a-z][a-z0-9-]*$/.test(name)) {
        throw new Error(`Invalid plugin name: ${name}`);
      }
      if (
        entry !== undefined && (
          !entry || typeof entry !== "object" || Array.isArray(entry) ||
          (entry.enabled !== undefined && typeof entry.enabled !== "boolean") ||
          (entry.trust !== undefined && entry.trust !== "sandboxed" &&
            entry.trust !== "trusted") ||
          (entry.classification !== undefined &&
            (typeof entry.classification !== "string" ||
              !parseClassification(entry.classification).ok))
        )
      ) throw new Error("Invalid plugin configuration");

      if (entry?.enabled !== true) continue;
      const root = resolvePluginsRoot();
      const pluginDir = join(root, name);
      const entryPoint = join(pluginDir, "mod.ts");
      const file = await Deno.lstat(entryPoint).catch((error: unknown) => {
        // The bundled reviewer needs no installed module.
        if (
          name === "jev-no-bullshit" && error instanceof Deno.errors.NotFound
        ) {
          return undefined;
        }
        throw error;
      });
      if (!file) continue;
      if (
        !isRealPathWithinJail(entryPoint, root) ||
        !(await Deno.lstat(pluginDir)).isDirectory ||
        !file.isFile
      ) {
        throw new Error("Plugin entry point is missing or unsafe");
      }
      const plugin = await loadConfiguredPlugin(
        name,
        pluginDir,
        entry,
        getSessionTaint,
        () => publishLogs,
      );
      if (!plugin) throw new Error("Plugin failed to initialize");
      replacements.set(name, plugin);
    }
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    dispose,
    commit(
      registry: PluginRegistry,
      toolClassifications: Map<string, ClassificationLevel>,
      integrationClassifications: Map<string, ClassificationLevel>,
    ) {
      for (const name of changed) {
        const previous = registry.getPlugin(name);
        const replacement = replacements.get(name);
        const prefix = `plugin_${name}_`;
        if (previous) registry.unregisterPlugin(name);
        if (replacement) {
          registry.registerPlugin(replacement);
          toolClassifications.set(prefix, replacement.classification);
          integrationClassifications.set(prefix, replacement.classification);
        } else {
          toolClassifications.delete(prefix);
          integrationClassifications.delete(prefix);
        }
        previous?.dispose?.();
      }
      replacements.clear();
      publishLogs = true;
    },
  };
}

/** Scan and load a config-enabled plugin using the startup trust checks. */
async function loadConfiguredPlugin(
  name: string,
  pluginDir: string,
  pluginCfg: PluginConfigEntry,
  getSessionTaint: () => ClassificationLevel,
  stagedLogs?: () => boolean,
): Promise<
  (RegisteredPlugin & { classification: ClassificationLevel }) | undefined
> {
  const scanned = await scanPluginDirectory(pluginDir);
  if (!scanned.ok) return;
  const acquired = await acquirePluginExecutor({
    pluginDir,
    configTrust: pluginCfg.trust ?? "sandboxed",
    context: buildStartupPluginContext(
      name,
      pluginCfg,
      getSessionTaint,
      stagedLogs,
    ),
    initialize: stagedLogs !== undefined,
  });
  if (!acquired.ok) {
    if (!stagedLogs) {
      pluginLog.error("Plugin initialization failed", {
        operation: "initializePlugins",
        plugin: name,
        err: acquired.error,
      });
    }
    return;
  }

  const { loaded, executor, dispose } = acquired.value;
  if (loaded.exports.manifest.name !== name) {
    dispose?.();
    return;
  }
  return {
    classification: pluginClassification(
      loaded.exports.manifest.classification,
      pluginCfg.classification,
    ),
    loaded,
    executor,
    namespacedTools: namespaceToolDefinitions(
      name,
      loaded.exports.toolDefinitions,
    ),
    dispose,
  };
}

/** Build the PluginContext used for startup-registered plugins. */
function buildStartupPluginContext(
  name: string,
  pluginCfg: PluginConfigEntry,
  getSessionTaint: () => ClassificationLevel,
  logsEnabled: () => boolean = () => true,
): PluginContext {
  return {
    pluginName: name,
    getSessionTaint,
    escalateTaint: () => {
      // Taint escalation is handled by the hook runner at the gateway layer.
      // Plugins cannot directly escalate taint — this is a no-op placeholder.
    },
    log: {
      debug: (msg, ctx) => {
        if (logsEnabled()) pluginLog.debug(msg, { ...ctx, plugin: name });
      },
      info: (msg, ctx) => {
        if (logsEnabled()) pluginLog.info(msg, { ...ctx, plugin: name });
      },
      warn: (msg, ctx) => {
        if (logsEnabled()) pluginLog.warn(msg, { ...ctx, plugin: name });
      },
      error: (msg, ctx) => {
        if (logsEnabled()) pluginLog.error(msg, { ...ctx, plugin: name });
      },
    },
    config: (pluginCfg as Record<string, unknown>) ?? {},
  };
}
