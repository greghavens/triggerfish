/**
 * Telegram channel adapter wiring for gateway startup.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type { UserId } from "../../../core/types/session.ts";
import type { ChannelMessage } from "../../../channels/types.ts";
import { createTelegramChannel } from "../../../channels/telegram/adapter.ts";
import { buildSendEvent } from "../../chat.ts";
import { applyChannelOwnerTrust } from "../../channel_owner_trust.ts";
import type { TrustedChannelMessage } from "../../channel_owner_trust.ts";
import type { ChannelWiringDeps } from "./channels_shared.ts";
import type { OwnerIdentityRejection } from "./channels_shared.ts";
import {
  failClosedOnInvalidOwnerIdentity,
  resolveChannelClassification,
  warnChannelWiredWithoutOwner,
} from "./channels_shared.ts";
import type { NotificationService } from "../../notifications/notifications.ts";
import { createLogger } from "../../../core/logger/mod.ts";

const log = createLogger("startup-channels-telegram");

/** Telegram channel config from triggerfish.yaml. */
export interface TelegramChannelConfig {
  readonly botToken?: string;
  /** Numeric Telegram user id; a quoted digit string is accepted too. */
  readonly ownerId?: number | string;
  readonly classification?: string;
  readonly user_classifications?: Record<string, string>;
  readonly respond_to_unclassified?: boolean;
}

/** Respond to the /start command with a greeting. */
function respondToStartCommand(
  adapter: ReturnType<typeof createTelegramChannel>,
  sessionId: string | undefined,
): void {
  adapter.send({
    content: "Triggerfish connected. You can chat with me here.",
    sessionId: sessionId,
  }).catch((err) => log.error("Telegram /start greeting send failed", err));
}

/** Reset session and notify owner on /clear command. */
function handleClearCommand(
  adapter: ReturnType<typeof createTelegramChannel>,
  chatSession: ChannelWiringDeps["chatSession"],
  notificationService: NotificationService,
  sessionId: string | undefined,
): void {
  chatSession.clear();
  adapter.clearChat(sessionId ?? "")
    .then(() =>
      adapter.send({
        content:
          "Session cleared. Your context and taint level have been reset to PUBLIC.\n\nWhat would you like to do?",
        sessionId: sessionId,
      })
    )
    .then(() => notificationService.flushPending("owner" as UserId))
    .catch((err) => log.error("Telegram /clear session reset failed", err));
}

/** Canonical Telegram user id: positive decimal digits, no leading zeros. */
function canonicalTelegramUserId(digits: string): string | undefined {
  const stripped = digits.replace(/^0+/, "");
  return stripped === "" ? undefined : stripped;
}

/** A raw YAML ownerId classified as absent, a digit string, or invalid. */
type TelegramOwnerIdInput =
  | { readonly kind: "absent" }
  | { readonly kind: "digits"; readonly digits: string }
  | { readonly kind: "invalid"; readonly valueType: string };

/** Classify a quoted ownerId string (digits must fit a safe integer). */
function classifyTelegramOwnerIdString(raw: string): TelegramOwnerIdInput {
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "absent" };
  if (!/^\d+$/.test(trimmed)) {
    return { kind: "invalid", valueType: "non-numeric string" };
  }
  return Number.isSafeInteger(Number(trimmed))
    ? { kind: "digits", digits: trimmed }
    : { kind: "invalid", valueType: "out-of-range numeric string" };
}

/** Classify a raw YAML ownerId value as absent, a digit string, or invalid. */
function classifyTelegramOwnerId(raw: unknown): TelegramOwnerIdInput {
  if (raw === undefined || raw === null) return { kind: "absent" };
  if (typeof raw === "string") return classifyTelegramOwnerIdString(raw);
  if (typeof raw !== "number") {
    return { kind: "invalid", valueType: typeof raw };
  }
  return Number.isSafeInteger(raw) && raw >= 0
    ? { kind: "digits", digits: String(raw) }
    : { kind: "invalid", valueType: "out-of-range or non-integer number" };
}

/**
 * Validate a Telegram ownerId into its canonical form — the exact string the
 * adapter writes to `senderId` (`String(ctx.from.id)`). A YAML number and a
 * quoted string both canonicalise (leading zeros stripped, so `"0123"` and
 * `123` agree). `0`, written by older setup prompts for a blank answer, means
 * unconfigured; Telegram never assigns user id 0. Anything else — negative,
 * fractional, unsafe or non-numeric (`"abc"`) — is invalid.
 */
export function resolveTelegramOwnerIdentity(
  raw: unknown,
): Result<string | undefined, OwnerIdentityRejection> {
  const input = classifyTelegramOwnerId(raw);
  if (input.kind === "absent") return { ok: true, value: undefined };
  if (input.kind === "invalid") {
    return {
      ok: false,
      error: {
        key: "channels.telegram.ownerId",
        valueType: input.valueType,
        fix: "set ownerId to your numeric Telegram user id (from @getmyid_bot)",
      },
    };
  }
  return { ok: true, value: canonicalTelegramUserId(input.digits) };
}

/**
 * Telegram owner identity used by BOTH the gateway trust decision and the
 * adapter (as `Number(...)`), so the two can never disagree. Invalid values
 * are logged at ERROR and the channel is wired without an owner.
 */
export function resolveTelegramOwnerSenderId(
  config: TelegramChannelConfig,
): string | undefined {
  return failClosedOnInvalidOwnerIdentity(
    resolveTelegramOwnerIdentity(config.ownerId),
  );
}

/**
 * Handle a raw inbound Telegram message. Owner trust is decided by the
 * gateway from the configured ownerId before any owner-only branch.
 */
function handleTelegramMessage(opts: {
  readonly msg: ChannelMessage;
  readonly adapter: ReturnType<typeof createTelegramChannel>;
  readonly deps: ChannelWiringDeps;
  readonly ownerSenderId: string | undefined;
}): void {
  const trusted = applyChannelOwnerTrust({
    channelType: "telegram",
    msg: opts.msg,
    ownerSenderId: opts.ownerSenderId,
  });
  dispatchTrustedTelegramMessage(trusted, opts.adapter, opts.deps);
}

/** Dispatch a gateway-trusted Telegram message to commands or chat. */
function dispatchTrustedTelegramMessage(
  msg: TrustedChannelMessage,
  adapter: ReturnType<typeof createTelegramChannel>,
  deps: ChannelWiringDeps,
): void {
  const { chatSession, notificationService } = deps;

  if (msg.content === "/start") {
    respondToStartCommand(adapter, msg.sessionId);
    return;
  }

  if (msg.content === "/clear" && msg.isOwner === true) {
    handleClearCommand(
      adapter,
      chatSession,
      notificationService,
      msg.sessionId,
    );
    return;
  }

  if (msg.isOwner === true) {
    const sendEvent = buildSendEvent(adapter, "Telegram", msg);
    chatSession.executeAgentTurn(msg.content, sendEvent)
      .catch((err) => log.error("Telegram owner executeAgentTurn failed", err));
  } else {
    chatSession.handleChannelMessage(msg, "telegram")
      .catch((err) =>
        log.error("Telegram external handleChannelMessage failed", err)
      );
  }
}

/** Register Telegram notification channel for owner. */
function registerTelegramNotifications(opts: {
  readonly notificationService: NotificationService;
  readonly adapter: ReturnType<typeof createTelegramChannel>;
  readonly ownerId: number | undefined;
  readonly classification: ClassificationLevel;
}): void {
  const ownerChatId = opts.ownerId ? `telegram-${opts.ownerId}` : undefined;
  if (!ownerChatId) return;

  opts.notificationService.registerChannel({
    name: "telegram",
    classification: opts.classification,
    send: (msg) => opts.adapter.send({ content: msg, sessionId: ownerChatId }),
  });
}

/** Wire and connect Telegram channel adapter. */
export async function wireTelegramChannel(
  telegramConfig: TelegramChannelConfig,
  deps: ChannelWiringDeps,
): Promise<void> {
  if (!telegramConfig.botToken) return;

  const { chatSession, channelAdapters } = deps;
  const classification = resolveChannelClassification({
    channel: "telegram",
    field: "classification",
    raw: telegramConfig.classification,
    fallback: "PUBLIC",
  });
  const ownerSenderId = resolveTelegramOwnerSenderId(telegramConfig);
  warnChannelWiredWithoutOwner("telegram", ownerSenderId);
  const ownerId = ownerSenderId === undefined
    ? undefined
    : Number(ownerSenderId);

  const createAdapter = deps.adapterFactories?.telegram ??
    createTelegramChannel;
  const telegramAdapter = createAdapter({
    botToken: telegramConfig.botToken,
    ownerId,
    classification,
  });

  await chatSession.registerChannel("telegram", {
    adapter: telegramAdapter,
    channelName: "Telegram",
    classification,
    userClassifications: telegramConfig.user_classifications,
    respondToUnclassified: telegramConfig.respond_to_unclassified,
    ownerSenderId,
  });

  telegramAdapter.onMessage((msg) =>
    handleTelegramMessage({
      msg,
      adapter: telegramAdapter,
      deps,
      ownerSenderId,
    })
  );

  registerTelegramNotifications({
    notificationService: deps.notificationService,
    adapter: telegramAdapter,
    ownerId,
    classification,
  });

  await telegramAdapter.connect();
  channelAdapters.set("telegram", {
    adapter: telegramAdapter,
    classification,
    name: "Telegram",
  });
  log.info("Telegram channel connected");
}
