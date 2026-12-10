/**
 * Which messaging channels a configuration enables, for tool gating.
 *
 * Read at startup and again on every channels config change, so the
 * channel tool groups (e.g. Signal) follow the live configuration.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config.ts";
import type { ServiceAvailability } from "../../tools/defs/service_availability.ts";

/** The channel entries of ServiceAvailability. */
export type ChannelAvailability = Pick<
  ServiceAvailability,
  "signal" | "telegram" | "discord" | "whatsapp"
>;

/** Detect which messaging channels the configuration enables. */
export function detectChannelAvailability(
  config: Pick<TriggerFishConfig, "channels">,
): ChannelAvailability {
  const channels = config.channels;
  return {
    signal: channels?.signal !== undefined,
    telegram: (channels?.telegram as { botToken?: string } | undefined)
      ?.botToken !== undefined,
    discord: channels?.discord !== undefined,
    whatsapp: channels?.whatsapp !== undefined,
  };
}
