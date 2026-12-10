/**
 * Live `sentinel` settings for the assessment runtime.
 *
 * The coordinators, case manager, worker pool and planners are long-lived;
 * they read these settings at each decision instead of capturing them:
 * the worker limit on every reservation, the admission limit and mode on
 * every case refresh, the planner heartbeat on every planning round, model
 * access before any new model work, and the model routing, output language
 * and GitHub workflow scopes when a worker is created. Work already running
 * keeps the worker and route it started with.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import type { LlmProviderRegistry } from "../../../../core/types/llm.ts";
import { sentinelAssessmentModelRouting } from "../../../sentinel_model_routing.ts";
import { createLiveSection, type LiveSection } from "../live_section.ts";

/** The `sentinel` section, empty when absent. */
export type SentinelConfig = NonNullable<TriggerFishConfig["sentinel"]>;

/** Settings and model routing built from one `sentinel` snapshot. */
export interface SentinelSettings {
  readonly settings: SentinelConfig;
  readonly routing: ReturnType<typeof sentinelAssessmentModelRouting>;
}

/** Default gateway-wide Sentinel model worker limit. */
export const DEFAULT_SENTINEL_WORKER_LIMIT = 2;

/** Track the `sentinel` section and its model routing. */
export function createLiveSentinelSettings(
  config: TriggerFishConfig,
  log: Logger,
  registry: LlmProviderRegistry,
): LiveSection<SentinelSettings> {
  return createLiveSection({
    name: "sentinel",
    keys: ["sentinel"],
    initial: config,
    build(next) {
      const settings: SentinelConfig = next.sentinel ?? {};
      return {
        settings,
        routing: sentinelAssessmentModelRouting(
          registry,
          settings.model_profile_allowlists,
        ),
      };
    },
    log,
  });
}

/** Readers over the live Sentinel settings. */
export interface SentinelSettingReaders {
  readonly current: () => SentinelSettings;
  readonly modelAccess: () => boolean;
  readonly workerLimit: () => number;
  /** The configured admission limit; undefined for open rotation. */
  readonly admissionLimit: () => number | undefined;
  readonly plannerHeartbeat: () => number | undefined;
  readonly notifyIncidents: () => boolean;
}

/** Readers that consult the live settings on every call. */
export function sentinelSettingReaders(
  section: LiveSection<SentinelSettings>,
): SentinelSettingReaders {
  const settings = () => section.current().settings;
  return {
    current: section.current,
    modelAccess: () => settings().allow_model_access === true,
    workerLimit: () =>
      settings().model_worker_limit ?? DEFAULT_SENTINEL_WORKER_LIMIT,
    admissionLimit: () => settings().assessment_concurrency,
    plannerHeartbeat: () => settings().planner_heartbeat_seconds,
    notifyIncidents: () => settings().notify_incident_increases === true,
  };
}
