/**
 * Live configuration for gateway services.
 *
 * Every service that depends on triggerfish.yaml is a config-bus
 * subscriber: it builds its new value from the candidate file in `stage`
 * (a throw rejects the whole file), swaps it in on commit, and re-reads at
 * a safe boundary: in-flight work keeps what it started with, and the next
 * turn or job uses the new value.
 *
 * @module
 */

export {
  changedConfigKeys,
  type ConfigKey,
  createLiveSection,
  type LiveSection,
  type LiveSectionOptions,
  snapshotConfig,
} from "./live_section.ts";
export {
  type LiveConfigRegistry,
  liveConfigRegistry,
} from "./live_config_registry.ts";
export {
  type GatewayLiveSectionDeps,
  type GatewayLiveSections,
  gatewayLiveSections,
} from "./gateway_sections.ts";
export * from "./chat/mod.ts";
export * from "./recovery/mod.ts";
export * from "./sentinel/mod.ts";
export * from "./scheduler/mod.ts";
