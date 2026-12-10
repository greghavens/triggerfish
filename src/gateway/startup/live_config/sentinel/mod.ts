/**
 * Live Sentinel settings and model-access gating.
 * @module
 */

export {
  createLiveSentinelSettings,
  DEFAULT_SENTINEL_WORKER_LIMIT,
  type SentinelConfig,
  type SentinelSettingReaders,
  sentinelSettingReaders,
  type SentinelSettings,
} from "./sentinel_settings.ts";
export {
  type GatedPlanner,
  gatePlannerOnModelAccess,
  refuseWorkersWithoutModelAccess,
} from "./model_access_gate.ts";
