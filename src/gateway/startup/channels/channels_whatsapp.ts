/**
 * WhatsApp channel adapter wiring for gateway startup.
 *
 * @module
 */

import { parseClassification } from "../../../core/types/classification.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { UserId } from "../../../core/types/session.ts";
import type { ChannelMessage } from "../../../channels/types.ts";
import { createWhatsAppChannel } from "../../../channels/whatsapp/adapter.ts";
import { buildSendEvent } from "../../chat.ts";
import { applyChannelOwnerTrust } from "../../channel_owner_trust.ts";
import type { TrustedChannelMessage } from "../../channel_owner_trust.ts";
import type { ChannelWiringDeps } from "./channels_shared.ts";
import {
  failClosedOnInvalidOwnerIdentity,
  resolveStringOwnerIdentity,
  warnChannelWiredWithoutOwner,
} from "./channels_shared.ts";
import type { NotificationService } from "../../notifications/notifications.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { safeFetch } from "../../../tools/web/mod.ts";

const log = createLogger("startup-channels-whatsapp");

/** WhatsApp channel config from triggerfish.yaml (all credentials optional). */
export interface WhatsAppChannelConfig {
  readonly accessToken?: string;
  readonly phoneNumberId?: string;
  readonly verifyToken?: string;
  readonly appSecret?: string;
  readonly webhookPort?: number;
  readonly ownerPhone?: string;
  readonly classification?: string;
  readonly pairing?: boolean;
  readonly pairing_classification?: string;
  readonly user_classifications?: Record<string, string>;
  readonly respond_to_unclassified?: boolean;
}

/** Config with required credentials, after the caller has validated presence. */
export interface ValidatedWhatsAppConfig extends WhatsAppChannelConfig {
  readonly accessToken: string;
  readonly phoneNumberId: string;
  readonly verifyToken: string;
}

/** Type guard to narrow WhatsAppChannelConfig to ValidatedWhatsAppConfig. */
export function isValidatedWhatsAppConfig(
  config: WhatsAppChannelConfig,
): config is ValidatedWhatsAppConfig {
  return Boolean(
    config.accessToken && config.phoneNumberId && config.verifyToken,
  );
}

/** Reset session and notify owner on /clear command. */
function handleWhatsAppClearCommand(
  adapter: ReturnType<typeof createWhatsAppChannel>,
  chatSession: ChannelWiringDeps["chatSession"],
  notificationService: NotificationService,
  sessionId: string | undefined,
): void {
  log.warn("WhatsApp session cleared by owner", {
    operation: "handleWhatsAppClearCommand",
    sessionId,
  });
  chatSession.clear();
  adapter.send({
    content:
      "Session cleared. Your context and taint level have been reset to PUBLIC.\n\nWhat would you like to do?",
    sessionId: sessionId,
  }).then(() => notificationService.flushPending("owner" as UserId))
    .catch((err) =>
      log.error("WhatsApp /clear session reset send failed", {
        operation: "handleWhatsAppClearCommand",
        err,
        sessionId,
      })
    );
}

/** Route an owner message through the main agent turn. */
function routeOwnerWhatsAppMessage(
  msg: ChannelMessage,
  adapter: ReturnType<typeof createWhatsAppChannel>,
  chatSession: ChannelWiringDeps["chatSession"],
): void {
  const sendEvent = buildSendEvent(adapter, "WhatsApp", msg);
  chatSession.executeAgentTurn(msg.content, sendEvent)
    .catch((err) =>
      log.error("WhatsApp owner executeAgentTurn failed", {
        operation: "executeAgentTurn",
        err,
        sessionId: msg.sessionId,
      })
    );
}

/** Route an external message through the channel message handler. */
function routeExternalWhatsAppMessage(
  msg: ChannelMessage,
  chatSession: ChannelWiringDeps["chatSession"],
): void {
  chatSession.handleChannelMessage(msg, "whatsapp")
    .catch((err) =>
      log.error("WhatsApp external handleChannelMessage failed", {
        operation: "handleChannelMessage",
        err,
        sessionId: msg.sessionId,
      })
    );
}

/**
 * WhatsApp owner identity in `ChannelMessage.senderId` form: the adapter
 * writes the Cloud API `from` phone string verbatim and compares it with
 * `ownerPhone` by exact equality, so no normalisation is applied here. An
 * unquoted (numeric) ownerPhone is logged at ERROR and the channel is wired
 * without an owner (fail closed).
 */
export function resolveWhatsAppOwnerSenderId(
  config: WhatsAppChannelConfig,
): string | undefined {
  return failClosedOnInvalidOwnerIdentity(
    resolveStringOwnerIdentity({
      channel: "whatsapp",
      field: "ownerPhone",
      raw: config.ownerPhone,
    }),
  );
}

/**
 * Handle a raw inbound WhatsApp message. Owner trust is decided by the
 * gateway from the configured ownerPhone before any owner-only branch.
 */
function handleWhatsAppMessage(opts: {
  readonly msg: ChannelMessage;
  readonly adapter: ReturnType<typeof createWhatsAppChannel>;
  readonly deps: ChannelWiringDeps;
  readonly ownerSenderId: string | undefined;
}): void {
  const trusted = applyChannelOwnerTrust({
    channelType: "whatsapp",
    msg: opts.msg,
    ownerSenderId: opts.ownerSenderId,
  });
  dispatchTrustedWhatsAppMessage(trusted, opts.adapter, opts.deps);
}

/** Dispatch a gateway-trusted WhatsApp message to commands or chat. */
function dispatchTrustedWhatsAppMessage(
  msg: TrustedChannelMessage,
  adapter: ReturnType<typeof createWhatsAppChannel>,
  deps: ChannelWiringDeps,
): void {
  const { chatSession, notificationService } = deps;
  if (msg.content === "/clear" && msg.isOwner === true) {
    log.info("WhatsApp routing: /clear command from owner", {
      operation: "handleWhatsAppMessage",
      sessionId: msg.sessionId,
      isOwner: msg.isOwner,
    });
    handleWhatsAppClearCommand(
      adapter,
      chatSession,
      notificationService,
      msg.sessionId,
    );
    return;
  }
  if (msg.isOwner === true) {
    log.info("WhatsApp routing: owner message to agent", {
      operation: "handleWhatsAppMessage",
      sessionId: msg.sessionId,
      isOwner: true,
    });
    routeOwnerWhatsAppMessage(msg, adapter, chatSession);
  } else {
    log.info("WhatsApp routing: external message to channel handler", {
      operation: "handleWhatsAppMessage",
      sessionId: msg.sessionId,
      isOwner: false,
    });
    routeExternalWhatsAppMessage(msg, chatSession);
  }
}

/** Register WhatsApp notification channel for owner. */
function registerWhatsAppNotifications(opts: {
  readonly notificationService: NotificationService;
  readonly adapter: ReturnType<typeof createWhatsAppChannel>;
  readonly ownerPhone: string | undefined;
  readonly classification: ClassificationLevel;
}): void {
  if (!opts.ownerPhone) return;
  opts.notificationService.registerChannel({
    name: "whatsapp",
    classification: opts.classification,
    send: (msg) =>
      opts.adapter.send({
        content: msg,
        sessionId: `whatsapp-${opts.ownerPhone}`,
      }),
  });
}

/** Wrap safeFetch into a standard fetch signature for adapter injection. */
async function ssrfSafeFetchWrapper(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const mergedInit: RequestInit = input instanceof Request
    ? {
      method: input.method,
      headers: input.headers,
      body: input.body,
      ...init,
    }
    : (init ?? {});
  const result = await safeFetch(url, mergedInit);
  if (!result.ok) {
    log.warn("WhatsApp SSRF-safe fetch blocked outbound request", {
      operation: "ssrfSafeFetchWrapper",
      url,
      error: result.error,
    });
    throw new Error(`SSRF-safe fetch blocked: ${result.error}`);
  }
  return result.value;
}

/** Parse and validate the classification level from config — throws if invalid. */
function resolveClassification(raw: string | undefined): ClassificationLevel {
  const input = raw ?? "PUBLIC";
  const result = parseClassification(input);
  if (result.ok) return result.value;
  throw new Error(
    `WhatsApp channel classification invalid — startup rejected: ${input}`,
  );
}

/** Parse and validate the pairing classification level — throws if invalid. */
function resolvePairingClassification(
  raw: string | undefined,
): ClassificationLevel {
  const input = raw ?? "INTERNAL";
  const result = parseClassification(input);
  if (result.ok) return result.value;
  throw new Error(
    `WhatsApp pairing_classification invalid — startup rejected: ${input}`,
  );
}

/** Create the WhatsApp channel adapter with SSRF-safe fetch. */
function buildWhatsAppAdapter(
  whatsappConfig: ValidatedWhatsAppConfig,
  classification: ClassificationLevel,
  createAdapter: typeof createWhatsAppChannel,
): ReturnType<typeof createWhatsAppChannel> {
  return createAdapter({
    accessToken: whatsappConfig.accessToken,
    phoneNumberId: whatsappConfig.phoneNumberId,
    verifyToken: whatsappConfig.verifyToken,
    appSecret: whatsappConfig.appSecret,
    webhookPort: whatsappConfig.webhookPort,
    ownerPhone: whatsappConfig.ownerPhone,
    classification,
    fetchFn: ssrfSafeFetchWrapper,
  });
}

/** Register channel session, message handler, and notifications. */
async function registerWhatsAppSessionAndHandlers(
  whatsappAdapter: ReturnType<typeof createWhatsAppChannel>,
  whatsappConfig: ValidatedWhatsAppConfig,
  classification: ClassificationLevel,
  deps: ChannelWiringDeps,
): Promise<void> {
  await deps.chatSession.registerChannel("whatsapp", {
    adapter: whatsappAdapter,
    channelName: "WhatsApp",
    classification,
    userClassifications: whatsappConfig.user_classifications,
    respondToUnclassified: whatsappConfig.respond_to_unclassified,
    pairing: whatsappConfig.pairing,
    pairingClassification: resolvePairingClassification(
      whatsappConfig.pairing_classification,
    ),
    ownerSenderId: whatsappConfig.ownerPhone,
  });
  whatsappAdapter.onMessage((msg) =>
    handleWhatsAppMessage({
      msg,
      adapter: whatsappAdapter,
      deps,
      ownerSenderId: whatsappConfig.ownerPhone,
    })
  );
  registerWhatsAppNotifications({
    notificationService: deps.notificationService,
    adapter: whatsappAdapter,
    ownerPhone: whatsappConfig.ownerPhone,
    classification,
  });
}

/** Connect adapter and register in the channel adapter map. */
async function connectAndRegisterWhatsApp(
  whatsappAdapter: ReturnType<typeof createWhatsAppChannel>,
  channelAdapters: ChannelWiringDeps["channelAdapters"],
  classification: ClassificationLevel,
  webhookPort: number,
): Promise<void> {
  try {
    await whatsappAdapter.connect();
  } catch (err: unknown) {
    log.error("WhatsApp channel connect failed", {
      operation: "wireWhatsAppChannel",
      err,
      webhookPort,
    });
    throw err;
  }
  channelAdapters.set("whatsapp", {
    adapter: whatsappAdapter,
    classification,
    name: "WhatsApp",
  });
}

/** Wire and connect WhatsApp channel adapter. Caller must validate credentials. */
export async function wireWhatsAppChannel(
  rawConfig: ValidatedWhatsAppConfig,
  deps: ChannelWiringDeps,
): Promise<void> {
  const classification = resolveClassification(rawConfig.classification);
  const ownerPhone = resolveWhatsAppOwnerSenderId(rawConfig);
  warnChannelWiredWithoutOwner("whatsapp", ownerPhone);
  // Every consumer (adapter, gateway trust, notifications) sees the same
  // validated owner identity.
  const whatsappConfig: ValidatedWhatsAppConfig = { ...rawConfig, ownerPhone };
  const webhookPort = whatsappConfig.webhookPort ?? 8443;
  log.info("WhatsApp channel configured, connecting...", { webhookPort });
  const whatsappAdapter = buildWhatsAppAdapter(
    whatsappConfig,
    classification,
    deps.adapterFactories?.whatsapp ?? createWhatsAppChannel,
  );
  await registerWhatsAppSessionAndHandlers(
    whatsappAdapter,
    whatsappConfig,
    classification,
    deps,
  );
  await connectAndRegisterWhatsApp(
    whatsappAdapter,
    deps.channelAdapters,
    classification,
    webhookPort,
  );
  log.info("WhatsApp channel connected", { webhookPort });
}
