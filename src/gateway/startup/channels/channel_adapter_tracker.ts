/**
 * Tracks the live adapter of each wired channel and the conversations it has
 * seen, so a channels reload can disconnect exactly the adapter it replaces
 * and tell that channel's open conversations what changed.
 *
 * Wraps the adapter factories the wire<Channel>Channel functions call: the
 * adapter they build is recorded as the channel's live adapter, and every
 * inbound message's reply address (`sessionId`) is remembered before the
 * wiring's own handler runs. Owner trust is untouched: the wiring still
 * applies `applyChannelOwnerTrust` to every message.
 *
 * @module
 */

import { createTelegramChannel } from "../../../channels/telegram/adapter.ts";
import { createDiscordChannel } from "../../../channels/discord/adapter.ts";
import { createWhatsAppChannel } from "../../../channels/whatsapp/adapter.ts";
import { createGoogleChatChannel } from "../../../channels/googlechat/adapter.ts";
import { createSignalChannel } from "../../../channels/signal/adapter.ts";
import type {
  ChannelAdapter,
  ChannelMessage,
  MessageHandler,
} from "../../../channels/types.ts";
import type { ChannelAdapterFactories } from "./channels_shared.ts";

/** Reply addresses remembered per channel (most recent kept). */
const MAX_CONVERSATIONS_PER_CHANNEL = 256;

/** Live adapters and open conversations of the wired channels. */
export interface ChannelAdapterTracker {
  /** Factories to hand to the wiring; each records what it builds. */
  readonly factories: ChannelAdapterFactories;
  /** The channel's live adapter, if one has been built. */
  liveAdapter(channel: string): ChannelAdapter | undefined;
  /** Stop tracking the channel's adapter and return it. */
  releaseAdapter(channel: string): ChannelAdapter | undefined;
  /** Reply addresses of the channel's open conversations. */
  conversations(channel: string): readonly string[];
  /** Forget the channel's conversations (the channel was removed). */
  forgetConversations(channel: string): void;
}

/** Remember a reply address, keeping only the most recent ones. */
function rememberConversation(
  seen: Map<string, Set<string>>,
  channel: string,
  msg: ChannelMessage,
): void {
  if (typeof msg.sessionId !== "string" || msg.sessionId === "") return;
  const addresses = seen.get(channel) ?? new Set<string>();
  addresses.delete(msg.sessionId);
  addresses.add(msg.sessionId);
  if (addresses.size > MAX_CONVERSATIONS_PER_CHANNEL) {
    addresses.delete(addresses.values().next().value as string);
  }
  seen.set(channel, addresses);
}

/** The adapter, with inbound messages observed before its handler runs. */
function observeInbound<A extends ChannelAdapter>(
  adapter: A,
  observe: (msg: ChannelMessage) => void,
): A {
  return new Proxy(adapter, {
    get(target, prop) {
      if (prop === "onMessage") {
        return (handler: MessageHandler) =>
          target.onMessage((msg) => {
            observe(msg);
            handler(msg);
          });
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A factory whose adapters are recorded under the channel name. */
function trackedFactory<C, A extends ChannelAdapter>(
  channel: string,
  build: (config: C) => A,
  record: (channel: string, adapter: A) => A,
): (config: C) => A {
  return (config) => record(channel, build(config));
}

/** Wrap every adapter factory (the real one unless a test overrides it). */
function trackedFactories(
  base: ChannelAdapterFactories,
  record: <A extends ChannelAdapter>(channel: string, adapter: A) => A,
): ChannelAdapterFactories {
  return {
    telegram: trackedFactory(
      "telegram",
      base.telegram ?? createTelegramChannel,
      record,
    ),
    discord: trackedFactory(
      "discord",
      base.discord ?? createDiscordChannel,
      record,
    ),
    whatsapp: trackedFactory(
      "whatsapp",
      base.whatsapp ?? createWhatsAppChannel,
      record,
    ),
    googlechat: trackedFactory(
      "googlechat",
      base.googlechat ?? createGoogleChatChannel,
      record,
    ),
    signal: trackedFactory(
      "signal",
      base.signal ?? createSignalChannel,
      record,
    ),
  };
}

/** Create a tracker over the given (or real) adapter factories. */
export function createChannelAdapterTracker(
  base: ChannelAdapterFactories = {},
): ChannelAdapterTracker {
  const live = new Map<string, ChannelAdapter>();
  const seen = new Map<string, Set<string>>();
  const record = <A extends ChannelAdapter>(channel: string, adapter: A) => {
    const observed = observeInbound(
      adapter,
      (msg) => rememberConversation(seen, channel, msg),
    );
    live.set(channel, observed);
    return observed;
  };
  return {
    factories: trackedFactories(base, record),
    liveAdapter: (channel) => live.get(channel),
    releaseAdapter(channel) {
      const adapter = live.get(channel);
      live.delete(channel);
      return adapter;
    },
    conversations: (channel) => [...seen.get(channel) ?? []],
    forgetConversations: (channel) => void seen.delete(channel),
  };
}
