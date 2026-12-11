/**
 * Which configuration sections a reload applies live, and how.
 *
 * Every other key is live: `models` (provider registry swap at the next
 * turn), `plugins` (sandboxed plugin registry), `logging`, `network` (Tor
 * egress reconcile), `tool_approval` (approval rules swapped in every policy
 * engine), and keys that have no runtime consumer or whose
 * consumers read the shared config on each use (`classification`, `secrets`,
 * `daemon`, `debug`, and untyped keys such as `agent` or `integrations`).
 *
 * A reload is atomic for its live sections: every changed live section is
 * staged and validated first, then all are committed together. A change to a
 * section whose consumers are built once at startup (and have no in-place
 * rebuild yet) does not hold back the live sections: it keeps its running
 * value, is recorded as pending, and is reported by name and reason until a
 * restart applies it.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";
import {
  buildModelRegistry,
  validateModelsSection,
} from "./model_registry_build.ts";

/**
 * Sections whose consumers are built once at startup. Each reason names the
 * component that has to be rebuilt in place before the section can reload.
 */
export const STARTUP_BOUND_SECTIONS: Readonly<Record<string, string>> = {
  owner_context_compaction: "captured by the main chat session at creation",
  operator_workflows:
    "operator workflow plans are admitted once and journaled runs bind to plan fingerprints",
  delegated_goal_completion:
    "goal-completion plans are parsed once into the orchestrator factory",
  agent_recovery:
    "recovery executors, the team executor and scheduler recovery are built at startup",
  coding_projects: "coding project executor captures the project map",
  coding_defaults: "coding project executor captures the operator defaults",
  channels:
    "channel adapters, routing state and notification channels are connected once",
  sentinel:
    "assessment coordinator, worker pool and planners are built at startup",
  web:
    "search provider, domain allow/deny lists and browser domain policy are built at startup",
  google: "integration classification maps are built at startup",
  github:
    "classification maps and Sentinel workflow sources are built at startup",
  notion: "the Notion executor is built at startup",
  x: "the X executor is built at startup",
  caldav: "the CalDAV executor performs discovery at startup",
  scheduler:
    "the scheduler service timers and derived config are fixed at start",
  filesystem: "the default path classification is captured at startup",
  tools: "the tool floor registry overrides are captured at startup",
  mcp_servers: "MCP server connections are wired once at startup",
  mcp: "MCP server connections are wired once at startup",
};

/** Models settings that are wired into reviewed route wrappers at startup. */
const STARTUP_BOUND_MODELS: Readonly<Record<string, string>> = {
  live_route_allowlists:
    "reviewed route wrappers and the approval advisor capture the allowlists at startup",
};

/** One configuration key that changed. */
export interface ConfigSectionChange {
  readonly section: string;
  readonly reason?: string;
}

/** The changed top-level sections, split into live and startup-bound. */
export interface ConfigReloadPlan {
  readonly live: readonly string[];
  readonly startupBound: readonly ConfigSectionChange[];
}

/** Top-level keys whose value differs between two configurations. */
export function changedConfigSections(
  active: TriggerFishConfig,
  next: TriggerFishConfig,
): string[] {
  const before = active as unknown as Record<string, unknown>;
  const after = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !isDeepStrictEqual(before[key], after[key]))
    .sort();
}

/** Startup-bound models settings that differ. */
function changedStartupModels(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): ConfigSectionChange[] {
  return Object.entries(STARTUP_BOUND_MODELS).flatMap(([key, reason]) =>
    isDeepStrictEqual(
        (active as unknown as Record<string, unknown>)[key],
        (next as unknown as Record<string, unknown>)[key],
      )
      ? []
      : [{ section: `models.${key}`, reason }]
  );
}

/** Classify every changed section as live or startup-bound. */
export function planConfigReload(
  active: TriggerFishConfig,
  next: TriggerFishConfig,
): ConfigReloadPlan {
  const changed = changedConfigSections(active, next);
  const startupBound: ConfigSectionChange[] = changed.flatMap((section) =>
    Object.hasOwn(STARTUP_BOUND_SECTIONS, section)
      ? [{ section, reason: STARTUP_BOUND_SECTIONS[section] }]
      : []
  );
  if (changed.includes("models")) {
    startupBound.push(...changedStartupModels(active.models, next.models));
  }
  return {
    live: changed.filter((section) =>
      !Object.hasOwn(STARTUP_BOUND_SECTIONS, section)
    ),
    startupBound,
  };
}

/** Plugins that run in-process without the sandbox and are loaded once. */
const RESTART_BOUND_PLUGIN_REASON =
  "Obsidian and trusted plugins run in-process without the sandbox and are loaded once";

/** Plugin entries keyed by name, or undefined when the section is not a map. */
type PluginEntries = Readonly<Record<string, unknown>>;

/** True when a value is a plain object (not an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** True when a plugin entry loads in-process and so changes only on restart. */
function isRestartBoundPlugin(name: string, ...entries: unknown[]): boolean {
  return name === "obsidian" ||
    entries.some((entry) => isPlainObject(entry) && entry.trust === "trusted");
}

/** Restart-bound plugin entries whose value differs. */
function changedRestartBoundPlugins(
  active: PluginEntries,
  next: PluginEntries,
): string[] {
  const names = new Set([...Object.keys(active), ...Object.keys(next)]);
  return [...names].sort().filter((name) =>
    isRestartBoundPlugin(name, active[name], next[name]) &&
    !isDeepStrictEqual(active[name], next[name])
  );
}

/** Copy one key from `source` onto `target`, removing it when absent. */
function copyKey(
  target: Record<string, unknown>,
  source: Readonly<Record<string, unknown>>,
  key: string,
): void {
  if (Object.hasOwn(source, key)) target[key] = source[key];
  else delete target[key];
}

/** Startup-bound changes between the running and the candidate configuration. */
function startupBoundChanges(
  active: TriggerFishConfig,
  next: TriggerFishConfig,
): ConfigSectionChange[] {
  const plan = planConfigReload(active, next);
  const plugins = isPlainObject(next.plugins) || next.plugins === undefined
    ? changedRestartBoundPlugins(active.plugins ?? {}, next.plugins ?? {})
    : [];
  const held = isPlainObject(next.models)
    ? heldBackProviders(active.models, next.models)
    : [];
  return [
    ...plan.startupBound,
    ...held.map((name) => ({
      section: `models.providers.${name}`,
      reason: HELD_PROVIDER_REASON,
    })),
    ...plugins.map((name) => ({
      section: `plugins.${name}`,
      reason: RESTART_BOUND_PLUGIN_REASON,
    })),
  ];
}

/** The candidate plugins with restart-bound entries kept at their running value. */
function withRunningPlugins(
  active: TriggerFishConfig["plugins"],
  next: TriggerFishConfig["plugins"],
): TriggerFishConfig["plugins"] {
  if (next !== undefined && !isPlainObject(next)) return next;
  const running = (active ?? {}) as PluginEntries;
  const restartBound = changedRestartBoundPlugins(running, next ?? {});
  if (!restartBound.length) return next;
  const result: Record<string, unknown> = { ...next };
  for (const name of restartBound) copyKey(result, running, name);
  return result as TriggerFishConfig["plugins"];
}

/** Why a removed provider stays loaded until a restart. */
const HELD_PROVIDER_REASON =
  "the running models.live_route_allowlists still name this provider, so it stays loaded until a restart applies the new allowlists";

/** Provider names listed in a models section's reviewed route allowlists. */
function allowlistedProviders(models: TriggerFishConfig["models"]): string[] {
  const lists = Object.values(models.live_route_allowlists ?? {});
  return [...new Set(lists.flatMap((names) => names ?? []))].sort();
}

/**
 * Providers the running allowlists name that the candidate removes. They
 * stay in the registry until a restart applies the new allowlists with them.
 */
function heldBackProviders(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): string[] {
  const running = active.providers ?? {};
  const after = isPlainObject(next.providers) ? next.providers : {};
  return allowlistedProviders(active).filter((name) =>
    Object.hasOwn(running, name) && !Object.hasOwn(after, name)
  );
}

/** The candidate models with startup-bound settings and held providers kept. */
function withRunningModels(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): TriggerFishConfig["models"] {
  const running = active as unknown as Record<string, unknown>;
  const models = { ...next } as Record<string, unknown>;
  for (const key of Object.keys(STARTUP_BOUND_MODELS)) {
    copyKey(models, running, key);
  }
  const held = heldBackProviders(active, next);
  if (held.length) {
    const providers: Record<string, unknown> = { ...next.providers };
    for (const name of held) providers[name] = active.providers[name];
    models.providers = providers;
  }
  return models as unknown as TriggerFishConfig["models"];
}

/** The candidate with every startup-bound change kept at its running value. */
function withRunningStartupValues(
  active: TriggerFishConfig,
  next: TriggerFishConfig,
): TriggerFishConfig {
  const running = active as unknown as Record<string, unknown>;
  const result = { ...next } as unknown as Record<string, unknown>;
  for (const section of Object.keys(STARTUP_BOUND_SECTIONS)) {
    copyKey(result, running, section);
  }
  if (isPlainObject(next.models)) {
    result.models = withRunningModels(active.models, next.models);
  }
  const plugins = withRunningPlugins(active.plugins, next.plugins);
  if (plugins === undefined) delete result.plugins;
  else result.plugins = plugins;
  return result as unknown as TriggerFishConfig;
}

/** A reload split into what applies now and what waits for a restart. */
export interface LiveReloadPlan {
  /** The candidate with every startup-bound change kept at its running value. */
  readonly effective: TriggerFishConfig;
  /** Top-level sections that differ between the running config and `effective`. */
  readonly live: readonly string[];
  /** Startup-bound changes in the candidate that wait for a restart. */
  readonly pending: readonly ConfigSectionChange[];
}

/**
 * Fail when a changed models section could not start the gateway on its own.
 * Runs before any provider is held back, so the candidate's primary, routes,
 * System One, compaction model and allowlists must name its own providers.
 */
function requireStartableModels(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): void {
  if (isPlainObject(next) && !isDeepStrictEqual(active, next)) {
    validateModelsSection(next);
  }
}

/**
 * Split a candidate configuration: every live section applies now, and each
 * startup-bound change keeps its running value and is reported as pending.
 * A provider the running allowlists still name stays loaded when the
 * candidate removes it. Throws when the candidate's models section could not
 * start the gateway with its own providers alone.
 */
export function planLiveReload(
  active: TriggerFishConfig,
  next: TriggerFishConfig,
): LiveReloadPlan {
  requireStartableModels(active.models, next.models);
  const effective = withRunningStartupValues(active, next);
  return {
    effective,
    live: changedConfigSections(active, effective),
    pending: startupBoundChanges(active, next),
  };
}

/** Startup-bound changes saved in the file but not yet running. */
export interface PendingRestartSections {
  /** The pending changes of the configuration last accepted. */
  list(): readonly ConfigSectionChange[];
  /** Record the pending changes of a newly accepted configuration. */
  replace(changes: readonly ConfigSectionChange[]): void;
}

/** Create the record of startup-bound changes that wait for a restart. */
export function createPendingRestartSections(): PendingRestartSections {
  let pending: readonly ConfigSectionChange[] = [];
  return {
    list: () => pending,
    replace(changes) {
      pending = [...changes];
    },
  };
}

/** Replace the changed top-level keys of the shared configuration in place. */
export function assignConfigSections(
  config: TriggerFishConfig,
  next: TriggerFishConfig,
  sections: readonly string[],
): void {
  const target = config as unknown as Record<string, unknown>;
  const source = next as unknown as Record<string, unknown>;
  for (const section of sections) {
    if (Object.hasOwn(source, section)) target[section] = source[section];
    else delete target[section];
  }
}

/** Names of saved connections added, removed or changed between two models sections. */
export function diffModelConnections(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
) {
  const before = active.providers ?? {};
  const after = next.providers ?? {};
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const name of [...names].sort()) {
    if (!Object.hasOwn(before, name)) added.push(name);
    else if (!Object.hasOwn(after, name)) removed.push(name);
    else if (!isDeepStrictEqual(before[name], after[name])) changed.push(name);
  }
  return { added, removed, changed };
}

/** A staged models change: validated, applied only on commit. */
export interface StagedModelsChange {
  /** Log fields naming what changed. Contains names only, never secrets. */
  readonly detail: Readonly<Record<string, unknown>>;
  /** Swap the live registry. Turns already in flight keep their snapshot. */
  commit(): void;
}

/** Log fields describing a models change by name. */
function describeModelsChange(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): Record<string, unknown> {
  const changedKeys = changedConfigSections(
    active as unknown as TriggerFishConfig,
    next as unknown as TriggerFishConfig,
  );
  return {
    ...diffModelConnections(active, next),
    changedSettings: changedKeys.filter((key) => key !== "providers"),
    primary: `${next.primary.provider}/${next.primary.model ?? ""}`,
    classificationLevels: Object.keys(next.classification_models ?? {}).sort(),
  };
}

/**
 * Build the provider registry for the new models section. Throws when the
 * section is invalid, which rejects the reload and keeps the active models.
 */
export function stageModelsChange(
  baseDir: string,
  registry: LlmProviderRegistry,
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): StagedModelsChange {
  if (!registry.replaceConfiguration) {
    throw new Error("Models reload unavailable: registry cannot be replaced");
  }
  const replacement = buildModelRegistry(baseDir, next);
  const replace = registry.replaceConfiguration.bind(registry);
  return {
    detail: describeModelsChange(active, next),
    commit: () => replace(replacement),
  };
}

/**
 * True when a write to this dotted config key only takes effect after a
 * gateway restart. Every other key is applied live by the config reload.
 */
export function configKeyRequiresRestart(key: string): boolean {
  const [section, setting] = key.split(".");
  if (Object.hasOwn(STARTUP_BOUND_SECTIONS, section)) return true;
  if (section === "plugins") {
    return setting === undefined || setting === "obsidian";
  }
  return section === "models" &&
    (setting === undefined || Object.hasOwn(STARTUP_BOUND_MODELS, setting));
}
