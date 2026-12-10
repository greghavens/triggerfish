/**
 * Apply gateway settings whose live consumers can be updated together.
 * @module
 */

import { dirname } from "@std/path";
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
import { stageToolApprovalRules } from "../infra/tool_approval_reload.ts";
import {
  gateRebuiltConfigSections,
  notifyLiveConfigServices,
} from "../live_config/reload_gate.ts";
import {
  assignConfigSections,
  type ConfigSectionChange,
  type LiveReloadPlan,
  type PendingRestartSections,
  planLiveReload,
  type StagedModelsChange,
  stageModelsChange,
} from "./config_reload_sections.ts";
import type { PolicyEngine } from "../../../core/policy/engine.ts";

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

/** Services a reload updates in place. */
type ReloadTools =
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
    /** Where startup-bound changes waiting for a restart are recorded. */
    readonly pendingRestart?: PendingRestartSections;
  };

/** Everything one reload needs. */
interface ReloadContext {
  readonly bootstrap: BootstrapResult;
  readonly tools: ReloadTools;
  readonly torNetwork?: Pick<TorNetworkController, "applyConfig">;
}

/** Validate a parsed candidate and resolve its secrets. */
async function resolveCandidate(
  raw: Record<string, unknown>,
  keychain: ReloadTools["keychain"],
): Promise<TriggerFishConfig | "retry-secrets"> {
  checkConfigTree(raw);
  if (!enforceConfig(raw).ok) throw new Error("Invalid configuration");
  let resolved;
  try {
    resolved = await resolveConfigSecrets(raw, keychain);
  } catch {
    return "retry-secrets";
  }
  if (!resolved.ok) return "retry-secrets";
  if (!enforceConfig(resolved.value as Record<string, unknown>).ok) {
    throw new Error("Invalid resolved configuration");
  }
  return resolved.value as TriggerFishConfig;
}

/** Changes staged for one reload; nothing is live until commit. */
interface StagedReload {
  readonly level?: string;
  readonly plugins?: Awaited<ReturnType<typeof preparePluginChanges>>;
  readonly models?: StagedModelsChange;
  readonly toolApproval?: () => void;
}

/** Reject a plugins section that is not a map of plugin entries. */
function requirePluginMap(plugins: TriggerFishConfig["plugins"]): void {
  if (
    plugins !== undefined &&
    (!plugins || typeof plugins !== "object" || Array.isArray(plugins))
  ) throw new Error("Invalid plugin configuration");
}

/** Validate and prepare every changed live section; plugins load last. */
async function stageLiveSections(
  context: ReloadContext,
  next: TriggerFishConfig,
  sections: readonly string[],
): Promise<StagedReload> {
  requirePluginMap(next.plugins);
  const staged = stageInProcessSections(context, next, sections);
  // Plugin staging loads workers, so it runs only after every check passed.
  const plugins = sections.includes("plugins")
    ? await preparePluginChanges(
      context.bootstrap.config.plugins,
      next.plugins,
      () => context.tools.state.session.taint,
    )
    : undefined;
  return { ...staged, plugins };
}

/** Validate and prepare the live sections that load no code. */
function stageInProcessSections(
  context: ReloadContext,
  next: TriggerFishConfig,
  sections: readonly string[],
): Omit<StagedReload, "plugins"> {
  const changed = (section: string) => sections.includes(section);
  return {
    level: changed("logging") ? stageLogLevel(next.logging) : undefined,
    toolApproval: changed("tool_approval")
      ? stageToolApprovalRules(
        context.tools.policyEngines ?? [],
        next.tool_approval,
      )
      : undefined,
    models: changed("models") ? stageModelsReload(context, next) : undefined,
  };
}

/**
 * Stage the models section, logging the reason when it is rejected. Without
 * a live provider registry nothing can be swapped, so the section is left
 * unapplied (and is not reported as reloaded).
 */
function stageModelsReload(
  context: ReloadContext,
  next: TriggerFishConfig,
): StagedModelsChange | undefined {
  const { config, baseDir, log } = context.bootstrap;
  const fields = { operation: "configReload", section: "models" };
  const registry = context.tools.registry;
  if (!registry) {
    log.warn("Models section not reloaded: no live provider registry", fields);
    return undefined;
  }
  try {
    return stageModelsChange(baseDir, registry, config.models, next.models);
  } catch (err: unknown) {
    log.warn("Configuration reload rejected: invalid models section", {
      ...fields,
      reason: err instanceof Error ? err.message : "Models section invalid",
    });
    throw err;
  }
}

/** The staged sections that will actually change at commit. */
function appliedSections(
  sections: readonly string[],
  staged: StagedReload,
): string[] {
  return sections.filter((section) =>
    section !== "models" || staged.models !== undefined
  );
}

/** Make every staged section live and log what changed. */
function commitLiveSections(
  context: ReloadContext,
  next: TriggerFishConfig,
  sections: readonly string[],
  staged: StagedReload,
): void {
  const { bootstrap, tools, torNetwork } = context;
  staged.plugins?.commit(
    tools.pluginRegistry,
    tools.toolClassifications,
    tools.integrationClassifications,
  );
  staged.models?.commit();
  staged.toolApproval?.();
  const previous = { ...bootstrap.config };
  assignConfigSections(bootstrap.config, next, sections);
  notifyLiveConfigServices(bootstrap.config, previous);
  if (sections.includes("network")) reconcileNetwork(context, torNetwork);
  if (staged.level !== undefined) bootstrap.setLogLevel?.(staged.level);
  for (const section of sections) {
    bootstrap.log.info("Configuration section reloaded", {
      operation: "configReload",
      section,
      ...(section === "models" && staged.models?.detail),
    });
  }
}

/** Reconnect Tor egress for a changed network section. */
function reconcileNetwork(
  context: ReloadContext,
  torNetwork: ReloadContext["torNetwork"],
): void {
  void torNetwork?.applyConfig().catch((err: unknown) => {
    context.bootstrap.log.error(
      "Tor egress reconcile failed after config reload",
      {
        operation: "configReload",
        err,
      },
    );
  });
}

/** Record the startup-bound changes that wait for a restart and report them. */
function recordPendingRestart(
  context: ReloadContext,
  pending: readonly ConfigSectionChange[],
): void {
  context.tools.pendingRestart?.replace(pending);
  if (!pending.length) return;
  context.bootstrap.log.warn(
    "Configuration reload applied the live settings. Startup-only settings keep their running value until a restart.",
    {
      operation: "configReload",
      sections: pending.map(({ section }) => section),
      reasons: pending.map(({ section, reason }) => `${section}: ${reason}`),
    },
  );
}

/**
 * Split the candidate into live and pending changes, logging the reason when
 * it is rejected (its models section could not start on its own providers).
 */
function planCandidateReload(
  context: ReloadContext,
  next: TriggerFishConfig,
): LiveReloadPlan {
  try {
    return planLiveReload(context.bootstrap.config, next);
  } catch (err: unknown) {
    context.bootstrap.log.warn(
      "Configuration reload rejected: invalid models section",
      {
        operation: "configReload",
        section: "models",
        reason: err instanceof Error ? err.message : "Models section invalid",
      },
    );
    throw err;
  }
}

/**
 * Apply one candidate. Every live section is applied even when the file also
 * changes startup-only settings, which keep their running value and are
 * recorded as pending. Returns true once the candidate is accepted, false when
 * it is stale, and throws when it is invalid so the watcher restores the
 * previous file.
 */
async function applyCandidate(
  context: ReloadContext,
  raw: Record<string, unknown>,
  isCurrent: () => boolean,
  accept: () => void,
): Promise<boolean | "retry-secrets"> {
  if (!isCurrent()) return false;
  const next = await resolveCandidate(raw, context.tools.keychain);
  if (next === "retry-secrets") return next;
  if (!isCurrent()) return false;
  const plan = gateRebuiltConfigSections(
    context.bootstrap.config,
    planCandidateReload(context, next),
    context.bootstrap.log,
  );
  const accepted = () => {
    accept();
    recordPendingRestart(context, plan.pending);
  };
  if (!plan.live.length) {
    accepted();
    return true;
  }
  return await commitIfCurrent(context, plan, isCurrent, accepted);
}

/** Stage the live sections and commit them if the candidate is still current. */
async function commitIfCurrent(
  context: ReloadContext,
  plan: LiveReloadPlan,
  isCurrent: () => boolean,
  accept: () => void,
): Promise<boolean> {
  const staged = await stageLiveSections(context, plan.effective, plan.live);
  try {
    if (!isCurrent()) return false;
    const sections = appliedSections(plan.live, staged);
    commitLiveSections(context, plan.effective, sections, staged);
    accept();
    return true;
  } finally {
    staged.plugins?.dispose();
  }
}

/** Watch live configuration for the lifetime of the gateway. */
export function startGatewayConfigReload(
  bootstrap: BootstrapResult,
  tools: ReloadTools,
  torNetwork?: Pick<TorNetworkController, "applyConfig">,
): () => void {
  const { log } = bootstrap;
  const path = resolveConfigPath(bootstrap.baseDir);
  const context: ReloadContext = { bootstrap, tools, torNetwork };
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
        return withPluginRegistryChange(
          tools.pluginRegistry,
          () =>
            applyCandidate(context, raw, isCurrent, () => {
              validSource = source;
            }),
        );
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
