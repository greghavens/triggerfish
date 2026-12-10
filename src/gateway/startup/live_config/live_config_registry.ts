/**
 * Registers live-config services on the config bus.
 *
 * Every startup phase receives the same live configuration object, so a
 * service subscribes by passing that object; the bus stages, commits and
 * applies each accepted triggerfish.yaml as a whole.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config_types.ts";
import {
  listConfigSubscribers,
  subscribeConfig,
} from "../services/config_bus.ts";
import type { LiveSection } from "./live_section.ts";

/** Services that follow one gateway configuration. */
export interface LiveConfigRegistry {
  /** Read the live configuration at the point of use. */
  readonly read: () => TriggerFishConfig;
  /** Subscribe a live section to the config bus under its own name. */
  track<T>(section: LiveSection<T>): LiveSection<T>;
  /** Names of every config-bus subscriber, in subscription order. */
  list(): readonly string[];
}

/**
 * The registry for one shared gateway configuration object. Sections it
 * tracks are config-bus subscribers of that object.
 */
export function liveConfigRegistry(
  config: TriggerFishConfig,
): LiveConfigRegistry {
  return {
    read: () => config,
    track(section) {
      subscribeConfig(config, {
        name: section.name,
        stage: section.stage,
        apply: section.apply,
      });
      return section;
    },
    list: () => listConfigSubscribers(config),
  };
}
