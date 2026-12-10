/**
 * Channel adapter wiring for gateway startup.
 *
 * @module
 */

export { wireChannels } from "./channels.ts";
export type { ChannelWiringDeps } from "./channels_shared.ts";
export type { TelegramChannelConfig } from "./channels_telegram.ts";
export { wireTelegramChannel } from "./channels_telegram.ts";
export type { DiscordChannelConfig } from "./channels_discord.ts";
export { wireDiscordChannel } from "./channels_discord.ts";
export type {
  ValidatedWhatsAppConfig,
  WhatsAppChannelConfig,
} from "./channels_whatsapp.ts";
export {
  isValidatedWhatsAppConfig,
  wireWhatsAppChannel,
} from "./channels_whatsapp.ts";
export type {
  SignalChannelConfig,
  SignalDaemonState,
} from "./channels_signal.ts";
export { wireSignalChannel } from "./channels_signal.ts";
export type { GoogleChatChannelConfig } from "./channels_googlechat.ts";
export { wireGoogleChatChannel } from "./channels_googlechat.ts";
export {
  changedChannelNames,
  createChannelReloader,
  stageChannelsChange,
  subscribeChannelReloader,
} from "./channel_reload.ts";
export type {
  ChannelConfigSubscriber,
  ChannelReloader,
  ChannelReloaderDeps,
  ChannelReloadOutcome,
} from "./channel_reload.ts";
