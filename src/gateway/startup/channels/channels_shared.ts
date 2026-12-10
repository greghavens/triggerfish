/**
 * Shared types and config validation for channel adapter wiring during
 * gateway startup.
 *
 * @module
 */

import type { ChatSession } from "../../chat.ts";
import type { RegisteredChannel } from "../../tools/session/session_tools.ts";
import type { NotificationService } from "../../notifications/notifications.ts";
import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import { parseClassification } from "../../../core/types/classification.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import type { createTelegramChannel } from "../../../channels/telegram/adapter.ts";
import type { createDiscordChannel } from "../../../channels/discord/adapter.ts";
import type { createWhatsAppChannel } from "../../../channels/whatsapp/adapter.ts";
import type { createGoogleChatChannel } from "../../../channels/googlechat/adapter.ts";
import type { createSignalChannel } from "../../../channels/signal/adapter.ts";

const log = createLogger("startup-channels");

/**
 * Optional adapter constructors, one per channel. Production wiring omits
 * this and uses the real adapter factories; tests inject fakes to drive the
 * registered onMessage callback end to end.
 */
export interface ChannelAdapterFactories {
  readonly telegram?: typeof createTelegramChannel;
  readonly discord?: typeof createDiscordChannel;
  readonly whatsapp?: typeof createWhatsAppChannel;
  readonly googlechat?: typeof createGoogleChatChannel;
  readonly signal?: typeof createSignalChannel;
}

/** Shared dependencies for channel wiring. */
export interface ChannelWiringDeps {
  readonly chatSession: ChatSession;
  readonly notificationService: NotificationService;
  readonly channelAdapters: Map<string, RegisteredChannel>;
  /** Adapter constructor overrides (tests only). */
  readonly adapterFactories?: ChannelAdapterFactories;
}

/**
 * Warn at startup when an owner-bearing channel has no owner identifier.
 *
 * The gateway fails closed (`applyChannelOwnerTrust`: no sender is ever the
 * owner without a configured identifier), so the channel is wired
 * non-owner-only. This makes that default-deny decision visible.
 */
export function warnChannelWiredWithoutOwner(
  channel: string,
  ownerSenderId: string | undefined,
): void {
  if (ownerSenderId !== undefined && ownerSenderId.length > 0) return;
  log.warn(
    "Channel wired without an owner identifier — every sender is treated as a non-owner (fail closed)",
    { operation: "warnChannelWiredWithoutOwner", channel },
  );
}

/** Why a configured owner identity cannot be used (logged at ERROR). */
export interface OwnerIdentityRejection {
  /** Dotted config key, e.g. `channels.discord.ownerId`. */
  readonly key: string;
  /** What the YAML parser produced (`number`, `boolean`, `non-numeric string`, ...). */
  readonly valueType: string;
  /** How the operator fixes it. */
  readonly fix: string;
}

/**
 * Validate a string owner identity (Discord ownerId, WhatsApp ownerPhone,
 * Google Chat owner_email) at the config trust boundary.
 *
 * Absent or empty means "no owner". A non-string value — typically an
 * unquoted YAML number — is rejected rather than stringified: a Discord
 * snowflake above 2^53 has already been rounded by the YAML parser (so its
 * string form may name a different account), and a phone parsed as a number
 * has lost any leading `+`/`0`. The adapters compare these identities as the
 * exact strings the platforms send, so only a quoted string can match.
 */
export function resolveStringOwnerIdentity(opts: {
  readonly channel: string;
  readonly field: string;
  readonly raw: unknown;
}): Result<string | undefined, OwnerIdentityRejection> {
  if (opts.raw === undefined || opts.raw === null || opts.raw === "") {
    return { ok: true, value: undefined };
  }
  if (typeof opts.raw === "string") return { ok: true, value: opts.raw };
  return {
    ok: false,
    error: {
      key: `channels.${opts.channel}.${opts.field}`,
      valueType: typeof opts.raw,
      fix: `quote the value in triggerfish.yaml, e.g. ${opts.field}: "<value>"`,
    },
  };
}

/**
 * Fail closed on an unusable owner identity: log it at ERROR (key, type and
 * fix) and return undefined so the channel is wired without an owner. The
 * daemon keeps running; no sender on that channel gets owner trust.
 */
export function failClosedOnInvalidOwnerIdentity(
  resolved: Result<string | undefined, OwnerIdentityRejection>,
): string | undefined {
  if (resolved.ok) return resolved.value;
  log.error(
    "Channel owner identity invalid — wiring channel without an owner (fail closed)",
    {
      operation: "failClosedOnInvalidOwnerIdentity",
      key: resolved.error.key,
      valueType: resolved.error.valueType,
      fix: resolved.error.fix,
    },
  );
  return undefined;
}

/**
 * Resolve a channel classification level from raw config at the trust
 * boundary.
 *
 * An absent value uses the channel's documented fallback. A present value
 * is validated via `parseClassification`; an unparseable level (e.g. a typo
 * like "CONFIDENTAL") fails closed to PUBLIC — the most restrictive flow
 * target and non-owner ceiling — and is logged at WARN so the operator can
 * fix the config. Never trusts an unchecked cast.
 */
export function resolveChannelClassification(opts: {
  readonly channel: string;
  readonly field: string;
  readonly raw: string | undefined;
  readonly fallback: ClassificationLevel;
}): ClassificationLevel {
  if (opts.raw === undefined) return opts.fallback;
  const parsed = parseClassification(opts.raw);
  if (parsed.ok) return parsed.value;
  log.warn(
    "Channel classification unparseable — failing closed to PUBLIC",
    {
      operation: "resolveChannelClassification",
      channel: opts.channel,
      field: opts.field,
      value: opts.raw,
    },
  );
  return "PUBLIC";
}
