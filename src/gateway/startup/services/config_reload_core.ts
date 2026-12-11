/**
 * The gateway-wide config subscribers the reload watcher installs itself:
 * logging level, Tor egress, tool-approval rules, the model registry and the
 * plugin registry. Every other service subscribes where it is built.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config_types.ts";
import { USER_LEVEL_MAP } from "../../../core/logger/mod.ts";
import type { PolicyEngine } from "../../../core/policy/engine.ts";
import type { BootstrapResult } from "../bootstrap.ts";
import { stageToolApprovalRules } from "../infra/tool_approval_reload.ts";
import { preparePluginChanges } from "../tools/tool_infra_plugins.ts";
import type { ToolInfraResult } from "../tools/tool_infra_types.ts";
import {
  configSliceChanged,
  type StagedConfigChange,
  subscribeConfig,
} from "./config_bus.ts";
import { stageModelsChange } from "./config_reload_models.ts";
import type { TorNetworkController } from "./tor_network.ts";

/** Services the core subscribers update in place. */
export type ReloadTools =
  & Pick<
    ToolInfraResult,
    | "pluginRegistry"
    | "keychain"
    | "state"
    | "toolClassifications"
    | "integrationClassifications"
    | "serviceAvailability"
  >
  & {
    /** The live provider registry; models changes are applied to it. */
    readonly registry?: ToolInfraResult["registry"];
    /** Every gateway policy engine; tool_approval changes are applied to them. */
    readonly policyEngines?: readonly PolicyEngine[];
  };

/** Everything the core subscribers need. */
export interface CoreReloadContext {
  readonly bootstrap: BootstrapResult;
  readonly tools: ReloadTools;
  readonly torNetwork?: Pick<TorNetworkController, "applyConfig">;
}

/** Validate a logging section and return the level it selects. */
export function stageLogLevel(logging: TriggerFishConfig["logging"]): string {
  if (
    logging !== undefined && (
      !logging || typeof logging !== "object" || Array.isArray(logging) ||
      Object.keys(logging).some((key) => key !== "level")
    )
  ) throw new Error("Invalid logging configuration");
  const level = logging?.level ??
    (Deno.env.get("TRIGGERFISH_DEBUG") === "1" ? "debug" : "normal");
  if (
    typeof level !== "string" ||
    !Object.hasOwn(USER_LEVEL_MAP, level.trim().toLowerCase())
  ) {
    throw new Error("Invalid log level");
  }
  return level;
}

/** Subscribe the logging level. */
function subscribeLogging(context: CoreReloadContext): () => void {
  const { bootstrap } = context;
  return subscribeConfig(bootstrap.config, {
    name: "logging",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.logging)) return;
      const level = stageLogLevel(next.logging);
      return { commit: () => bootstrap.setLogLevel?.(level) };
    },
  });
}

/** Subscribe Tor egress, reconciled after a network change. */
function subscribeNetwork(context: CoreReloadContext): () => void {
  const { bootstrap, torNetwork } = context;
  return subscribeConfig(bootstrap.config, {
    name: "network",
    apply(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.network)) return;
      void torNetwork?.applyConfig().catch((err: unknown) => {
        bootstrap.log.error("Tor egress reconcile failed after config reload", {
          operation: "configReload",
          err,
        });
      });
    },
  });
}

/** Subscribe the tool-approval rules of every policy engine. */
function subscribeToolApproval(context: CoreReloadContext): () => void {
  const { bootstrap, tools } = context;
  return subscribeConfig(bootstrap.config, {
    name: "tool_approval",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.tool_approval)) return;
      const commit = stageToolApprovalRules(
        tools.policyEngines ?? [],
        next.tool_approval,
      );
      return { commit };
    },
  });
}

/** Subscribe the live provider registry. */
function subscribeModels(context: CoreReloadContext): () => void {
  const { bootstrap, tools } = context;
  return subscribeConfig(bootstrap.config, {
    name: "models",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.models)) return;
      if (!tools.registry) {
        bootstrap.log.warn(
          "Models change not applied: no live provider registry",
          {
            operation: "configReload",
            section: "models",
          },
        );
        return;
      }
      const staged = stageModelsChange(
        bootstrap.baseDir,
        tools.registry,
        previous.models,
        next.models,
      );
      return {
        commit() {
          staged.commit();
          bootstrap.log.info("Model configuration reloaded", {
            operation: "configReload",
            section: "models",
            ...staged.detail,
          });
        },
      };
    },
  });
}

/** Reject a plugins section that is not a map of plugin entries. */
function requirePluginMap(plugins: TriggerFishConfig["plugins"]): void {
  if (
    plugins !== undefined &&
    (!plugins || typeof plugins !== "object" || Array.isArray(plugins))
  ) throw new Error("Invalid plugin configuration");
}

/** Subscribe the plugin registry. Plugins load only after every check. */
function subscribePlugins(context: CoreReloadContext): () => void {
  const { bootstrap, tools } = context;
  return subscribeConfig(bootstrap.config, {
    name: "plugins",
    async stage(previous, next): Promise<StagedConfigChange | undefined> {
      requirePluginMap(next.plugins);
      if (!configSliceChanged(previous, next, (c) => c.plugins)) return;
      const staged = await preparePluginChanges(
        previous.plugins,
        next.plugins,
        () => tools.state.session.taint,
      );
      return {
        commit: () =>
          staged.commit(
            tools.pluginRegistry,
            tools.toolClassifications,
            tools.integrationClassifications,
          ),
        dispose: () => staged.dispose(),
      };
    },
  });
}

/**
 * Install the core subscribers. Plugins subscribe last because staging them
 * starts workers, which should happen only once every other check passed.
 * Returns a function that removes them.
 */
export function subscribeCoreConfig(context: CoreReloadContext): () => void {
  const stops = [
    subscribeLogging(context),
    subscribeNetwork(context),
    subscribeToolApproval(context),
    subscribeModels(context),
    subscribePlugins(context),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
