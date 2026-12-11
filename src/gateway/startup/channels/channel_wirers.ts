/**
 * How each live channel is wired from its raw config entry. The same
 * wiring runs at startup and when a reload adds or reconfigures a channel,
 * so owner trust and classification are resolved identically both times.
 *
 * @module
 */

import { createLogger } from "../../../core/logger/mod.ts";
import type {
  LiveChannelName,
  RawChannelEntry,
} from "./channel_reload_validation.ts";
import type { ChannelWiringDeps } from "./channels_shared.ts";
import { wireTelegramChannel } from "./channels_telegram.ts";
import type { TelegramChannelConfig } from "./channels_telegram.ts";
import { wireDiscordChannel } from "./channels_discord.ts";
import type { DiscordChannelConfig } from "./channels_discord.ts";
import {
  isValidatedWhatsAppConfig,
  wireWhatsAppChannel,
} from "./channels_whatsapp.ts";
import type { WhatsAppChannelConfig } from "./channels_whatsapp.ts";
import { wireSignalChannel } from "./channels_signal.ts";
import type {
  SignalChannelConfig,
  SignalDaemonState,
} from "./channels_signal.ts";

const log = createLogger("startup-channels");

/**
 * Wire one channel from its entry. Signal returns the state of the
 * signal-cli daemon it may spawn, so shutdown and rewiring can stop it.
 */
export type ChannelWirer = (
  entry: RawChannelEntry,
  deps: ChannelWiringDeps,
) => Promise<SignalDaemonState | void>;

/** Wire Telegram when a bot token is configured. */
async function wireTelegramEntry(
  entry: RawChannelEntry,
  deps: ChannelWiringDeps,
): Promise<void> {
  const config = entry as TelegramChannelConfig;
  if (config.botToken) await wireTelegramChannel(config, deps);
}

/** Wire WhatsApp when its credentials are present; otherwise skip it. */
async function wireWhatsAppEntry(
  entry: RawChannelEntry,
  deps: ChannelWiringDeps,
): Promise<void> {
  const config = entry as WhatsAppChannelConfig;
  if (isValidatedWhatsAppConfig(config)) {
    await wireWhatsAppChannel(config, deps);
    return;
  }
  log.warn(
    "WhatsApp config present but credentials missing or invalid — skipping channel",
    {
      operation: "wireMessageChannels",
      hasAccessToken: Boolean(config.accessToken),
      hasPhoneNumberId: Boolean(config.phoneNumberId),
      hasVerifyToken: Boolean(config.verifyToken),
    },
  );
}

/** The production wiring of every live channel. */
export const DEFAULT_CHANNEL_WIRERS: Readonly<
  Record<LiveChannelName, ChannelWirer>
> = {
  telegram: wireTelegramEntry,
  discord: (entry, deps) =>
    wireDiscordChannel(entry as DiscordChannelConfig, deps),
  whatsapp: wireWhatsAppEntry,
  signal: (entry, deps) =>
    Promise.resolve(wireSignalChannel(entry as SignalChannelConfig, deps)),
};
