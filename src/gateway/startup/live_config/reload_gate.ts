/**
 * Reload gate for the sections whose services rebuild in place.
 *
 * Before a reload commits, each changed section listed in
 * {@link REBUILT_CONFIG_SECTIONS} is built by every live service that
 * depends on it. A section a service cannot build is rejected on its own:
 * it keeps its running value (in the shared config too) and a WARN names
 * the section, the service and the reason. Every other live section still
 * applies.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { Logger } from "../../../core/logger/mod.ts";
import type { LiveReloadPlan } from "../services/config_reload_sections.ts";
import {
  liveConfigRegistry,
  type LiveConfigRejection,
} from "./live_config_registry.ts";
import type { ConfigKey } from "./live_section.ts";

/** Sections whose startup-built services are rebuilt by a reload. */
export const REBUILT_CONFIG_SECTIONS: readonly ConfigKey[] = [
  "sentinel",
  "scheduler",
  "agent_recovery",
  "delegated_goal_completion",
  "operator_workflows",
  "coding_projects",
  "owner_context_compaction",
];

/** The candidate with one key put back to its running value. */
function keepRunningValue(
  active: TriggerFishConfig,
  effective: TriggerFishConfig,
  key: ConfigKey,
): TriggerFishConfig {
  const result = { ...effective } as Record<string, unknown>;
  const running = active as unknown as Record<string, unknown>;
  if (Object.hasOwn(running, key)) result[key] = running[key];
  else delete result[key];
  return result as unknown as TriggerFishConfig;
}

/** Log one rejected section. */
function warnRejected(
  log: Logger,
  key: ConfigKey,
  rejection: LiveConfigRejection,
): void {
  log.warn("Configuration section rejected; keeping its running value", {
    operation: "configReload",
    section: key,
    component: rejection.section,
    reason: rejection.reason,
  });
}

/**
 * Drop every rebuilt section the live services cannot build from the plan,
 * keeping its running value. Other sections are left as planned.
 */
export function gateRebuiltConfigSections(
  active: TriggerFishConfig,
  plan: LiveReloadPlan,
  log: Logger,
): LiveReloadPlan {
  const registry = liveConfigRegistry(active);
  let effective = plan.effective;
  const rejected = new Set<string>();
  for (const key of REBUILT_CONFIG_SECTIONS) {
    if (!plan.live.includes(key)) continue;
    const rejection = registry.check(effective, [key]);
    if (!rejection) continue;
    warnRejected(log, key, rejection);
    effective = keepRunningValue(active, effective, key);
    rejected.add(key);
  }
  if (!rejected.size) return plan;
  return {
    ...plan,
    effective,
    live: plan.live.filter((section) => !rejected.has(section)),
  };
}

/**
 * Tell every live service about a committed reload. Call after the shared
 * config holds the new sections; `previous` is a copy taken before.
 */
export function notifyLiveConfigServices(
  config: TriggerFishConfig,
  previous: TriggerFishConfig,
): void {
  liveConfigRegistry(config).notify(previous, config);
}
