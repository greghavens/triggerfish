/**
 * Apply gateway settings whose live consumers can be updated together.
 * @module
 */

import { dirname } from "@std/path";
import { isDeepStrictEqual } from "node:util";
import { resolveConfigPath } from "../../../cli/config/paths.ts";
import { enforceConfig } from "../../../core/config.ts";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import { USER_LEVEL_MAP } from "../../../core/logger/mod.ts";
import { resolveConfigSecrets } from "../../../core/secrets/resolver.ts";
import { resolveGitHubToken } from "../../../integrations/github/mod.ts";
import { withPluginRegistryChange } from "../../../plugin/registry.ts";
import type { BootstrapResult } from "../bootstrap.ts";
import { preparePluginChanges } from "../tools/tool_infra_plugins.ts";
import type { ToolInfraResult } from "../tools/tool_infra_types.ts";
import { createConfigWatcher } from "./config_watcher.ts";
import type { TorNetworkController } from "./tor_network.ts";

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const CREDENTIAL_CHECK_MS = 5_000;

/** Open only the operator's protected config, including after atomic replacement. */
function protectedConfigReader(path: string): () => string {
  const dir = dirname(path);
  const original = Deno.lstatSync(dir);
  const uid = Deno.uid();
  return () => {
    const parent = Deno.lstatSync(dir);
    const entry = Deno.lstatSync(path);
    if (
      !parent.isDirectory || parent.ino !== original.ino ||
      parent.dev !== original.dev || ((parent.mode ?? 0) & 0o022) !== 0 ||
      (uid !== null && parent.uid !== uid && parent.uid !== 0) ||
      !entry.isFile || ((entry.mode ?? 0) & 0o022) !== 0 ||
      (uid !== null && entry.uid !== uid && entry.uid !== 0) ||
      entry.size > MAX_CONFIG_BYTES
    ) throw new Error("Unsafe configuration path");

    using file = Deno.openSync(path, { read: true });
    const opened = file.statSync();
    if (
      !opened.isFile || opened.ino !== entry.ino || opened.dev !== entry.dev ||
      opened.uid !== entry.uid || opened.mode !== entry.mode ||
      opened.size > MAX_CONFIG_BYTES
    ) {
      throw new Error("Configuration file replaced during open");
    }
    const bytes = new Uint8Array(opened.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = file.readSync(bytes.subarray(length));
      if (count === null) break;
      length += count;
    }
    if (length !== opened.size || length > MAX_CONFIG_BYTES) {
      throw new Error("Configuration file changed during read");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    );
  };
}

/** Preserve the rejected text privately before restoring the last working YAML. */
function restoreConfigFile(
  path: string,
  source: string,
  rejected: string,
  isCurrent: () => boolean,
): boolean {
  const staged: string[] = [];
  function stage(text: string): string {
    const file = Deno.makeTempFileSync({
      dir: dirname(path),
      prefix: ".config-rollback-",
    });
    staged.push(file);
    Deno.writeTextFileSync(file, text, { mode: 0o600 });
    return file;
  }
  try {
    if (!isCurrent()) return false;
    const uid = Deno.uid();
    if (uid !== null && Deno.lstatSync(path).uid !== uid) {
      throw new Error("Cannot preserve configuration ownership");
    }
    const replacement = stage(source);
    const recoveryCopy = stage(rejected);
    if (!isCurrent()) return false;
    Deno.renameSync(recoveryCopy, path + ".rejected");
    if (!isCurrent()) return false;
    Deno.renameSync(replacement, path);
    return true;
  } finally {
    for (const file of staged) {
      try {
        Deno.removeSync(file);
      } catch {
        // Committed staging files have already been renamed.
      }
    }
  }
}

/** Bound alias expansion before the recursive secret resolver runs. */
function checkConfigTree(config: unknown) {
  let budget = 100_000;
  function visit(value: unknown, depth: number) {
    if (--budget < 0 || depth > 64) {
      throw new Error("Configuration tree too large");
    }
    if (value === "secret:") throw new Error("Empty secret reference");
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__") throw new Error("Invalid configuration key");
      visit(child, depth + 1);
    }
  }
  visit(config, 0);
}

function stageLogLevel(logging: TriggerFishConfig["logging"]): string {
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

/** Watch live configuration for the lifetime of the gateway. */
export function startGatewayConfigReload(
  bootstrap: BootstrapResult,
  tools: Pick<
    ToolInfraResult,
    | "pluginRegistry"
    | "keychain"
    | "state"
    | "toolClassifications"
    | "integrationClassifications"
    | "serviceAvailability"
  >,
  torNetwork?: Pick<TorNetworkController, "applyConfig">,
): () => void {
  const { config, log } = bootstrap;
  const path = resolveConfigPath(bootstrap.baseDir);
  let validSource = bootstrap.configSource;
  let stopWatcher: (() => void) | undefined;
  try {
    const watcher = createConfigWatcher(path, {
      read: protectedConfigReader(path),
      onError(phase, candidate) {
        if (
          candidate && validSource !== undefined &&
          candidate.source !== validSource
        ) {
          try {
            if (
              restoreConfigFile(
                path,
                validSource,
                candidate.source,
                candidate.isCurrent,
              )
            ) {
              log.error(
                "Configuration reload rejected. The previous YAML was restored.",
                {
                  operation: "configReload",
                  phase,
                  rejectedPath: path + ".rejected",
                },
              );
              return;
            }
          } catch {
            log.error(
              "Could not restore the previous configuration file. The gateway is still using it in memory.",
              { operation: "configReload", phase },
            );
            return;
          }
        }
        if (phase === "secrets") {
          log.warn("Configuration secret lookup failed. Reload will retry.", {
            operation: "configReload",
            phase,
          });
          return;
        }
        log.error(
          phase === "watch"
            ? "Could not watch gateway configuration."
            : "Configuration reload rejected. The previous configuration is still active.",
          { operation: "configReload", phase },
        );
      },
      apply(raw, isCurrent, source) {
        return withPluginRegistryChange(tools.pluginRegistry, async () => {
          if (!isCurrent()) return false;
          checkConfigTree(raw);
          if (!enforceConfig(raw).ok) throw new Error("Invalid configuration");
          let resolved;
          try {
            resolved = await resolveConfigSecrets(raw, tools.keychain);
          } catch {
            return "retry-secrets" as const;
          }
          if (!resolved.ok) return "retry-secrets" as const;
          if (!isCurrent()) return false;
          if (!enforceConfig(resolved.value as Record<string, unknown>).ok) {
            throw new Error("Invalid resolved configuration");
          }
          const { plugins, logging, models, network, ...rest } = resolved
            .value as TriggerFishConfig;
          const {
            plugins: oldPlugins,
            logging: oldLogging,
            models: oldModels,
            network: oldNetwork,
            ...active
          } = config;
          const { image_generation, mesh_generation, ...startupModels } =
            models;
          const {
            image_generation: oldImage,
            mesh_generation: oldMesh,
            ...activeStartupModels
          } = oldModels;
          if (
            plugins !== undefined &&
            (!plugins || typeof plugins !== "object" || Array.isArray(plugins))
          ) throw new Error("Invalid plugin configuration");
          const loggingChanged = !isDeepStrictEqual(logging, oldLogging);
          const level = loggingChanged ? stageLogLevel(logging) : undefined;
          if (
            !isDeepStrictEqual(rest, active) ||
            !isDeepStrictEqual(startupModels, activeStartupModels)
          ) {
            validSource = source;
            log.warn(
              "Configuration reload requires a restart for startup-only settings.",
              { operation: "configReload" },
            );
            return false;
          }
          const pluginsChanged = !isDeepStrictEqual(plugins, oldPlugins);
          const networkChanged = !isDeepStrictEqual(network, oldNetwork);
          const imageChanged = !isDeepStrictEqual(image_generation, oldImage);
          const meshChanged = !isDeepStrictEqual(mesh_generation, oldMesh);
          if (
            !loggingChanged && !pluginsChanged && !networkChanged &&
            !imageChanged && !meshChanged
          ) {
            validSource = source;
            return true;
          }
          if (
            !isDeepStrictEqual(plugins?.obsidian, oldPlugins?.obsidian) ||
            [
              ...new Set([
                ...Object.keys(oldPlugins ?? {}),
                ...Object.keys(plugins ?? {}),
              ]),
            ]
              .some((name) => {
                const old = oldPlugins?.[name];
                const next = plugins?.[name];
                return (old?.trust === "trusted" ||
                  next?.trust === "trusted") &&
                  !isDeepStrictEqual(old, next);
              })
          ) {
            validSource = source;
            log.warn(
              "Changes to Obsidian or trusted plugins require a gateway restart.",
              {
                operation: "configReload",
              },
            );
            return false;
          }
          if (!isCurrent()) return false;
          const staged = await preparePluginChanges(
            oldPlugins,
            plugins,
            () => tools.state.session.taint,
          );
          try {
            if (!isCurrent()) return false;
            staged.commit(
              tools.pluginRegistry,
              tools.toolClassifications,
              tools.integrationClassifications,
            );
            Object.assign(config, {
              plugins,
              logging,
              network,
              ...(imageChanged || meshChanged
                ? {
                  models: {
                    ...oldModels,
                    ...(imageChanged && { image_generation }),
                    ...(meshChanged && { mesh_generation }),
                  },
                }
                : {}),
            });
            if (networkChanged) {
              void torNetwork?.applyConfig().catch((err: unknown) => {
                log.error("Tor egress reconcile failed after config reload", {
                  operation: "configReload",
                  err: err instanceof Error ? err.message : String(err),
                });
              });
            }
            if (level !== undefined) bootstrap.setLogLevel?.(level);
            validSource = source;
            log.info("Gateway configuration reloaded.", {
              operation: "configReload",
            });
            return true;
          } finally {
            staged.dispose();
          }
        });
      },
    });
    watcher.start();
    stopWatcher = () => watcher.stop();
  } catch {
    log.error("Could not watch gateway configuration.", {
      operation: "configReload",
    });
  }

  // OS keychains can change without a corresponding YAML write. Executors
  // read the credential on use. This check only updates tool discovery.
  let stopped = false;
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      const token = await resolveGitHubToken({ secretStore: tools.keychain });
      if (!stopped) {
        Object.assign(tools.serviceAvailability, { github: token.ok });
      }
    } catch {
      // A backend exception should not change the discovery state.
    } finally {
      checking = false;
    }
  }, CREDENTIAL_CHECK_MS);

  return () => {
    stopped = true;
    clearInterval(timer);
    stopWatcher?.();
  };
}
