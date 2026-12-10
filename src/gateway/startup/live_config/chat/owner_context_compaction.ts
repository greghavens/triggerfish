/**
 * Live `owner_context_compaction`: read at the start of each owner turn.
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import { createLiveSection, type LiveSection } from "../live_section.ts";

/** Parse the setting; anything but a boolean or absence is rejected. */
export function readOwnerContextCompaction(config: TriggerFishConfig): boolean {
  const value = config.owner_context_compaction as unknown;
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error("owner_context_compaction must be a boolean");
  }
  return value === true;
}

/** Track `owner_context_compaction`; the next owner turn uses the new value. */
export function createLiveOwnerContextCompaction(
  config: TriggerFishConfig,
  log: Logger,
): LiveSection<boolean> {
  return createLiveSection({
    name: "owner_context_compaction",
    keys: ["owner_context_compaction"],
    initial: config,
    build: readOwnerContextCompaction,
    log,
  });
}
