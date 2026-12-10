/**
 * Live configuration for gateway services.
 *
 * Every service that depends on triggerfish.yaml subscribes with an
 * `(oldConfig, newConfig)` function, diffs its own keys, and rebuilds or
 * re-reads at a safe boundary: in-flight work keeps what it started with,
 * the next turn or job uses the new value, and an invalid change is
 * rejected with a WARN while the running value stays.
 *
 * Wire the registry to the config watcher with
 * {@link connectLiveConfigSubscribers}.
 *
 * @module
 */

export {
  changedConfigKeys,
  type ConfigKey,
  createLiveSection,
  type LiveApplyOutcome,
  type LiveConfigSubscriber,
  type LiveSection,
  type LiveSectionOptions,
  snapshotConfig,
} from "./live_section.ts";
export {
  connectLiveConfigSubscribers,
  createLiveConfigRegistry,
  type LiveConfigRegistry,
  liveConfigRegistry,
  type LiveConfigSubscription,
  type SubscribeToConfig,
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
