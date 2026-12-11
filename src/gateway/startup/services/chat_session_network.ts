/**
 * Chat session network wiring — Tidepool, Gateway, and channel setup.
 *
 * Wraps the chat session for Tidepool and Gateway clients, starts
 * network services, and wires messaging channels.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config.ts";
import { preserveChatSocketBinding } from "../../../core/owner_socket.ts";
import type { UserId } from "../../../core/types/session.ts";
import type { createLogger } from "../../../core/logger/mod.ts";
import type {
  CredentialPromptCallback,
  SecretPromptCallback,
} from "../../../tools/secrets.ts";
import { createA2UIHost } from "../../../tools/tidepool/host/mod.ts";
import type { createChatSession } from "../../chat.ts";
import { createGatewayServer } from "../../server/server.ts";
import { ensureGatewayToken } from "../../../cli/config/paths.ts";
import type { createEnhancedSessionManager } from "../../sessions.ts";
import type { createNotificationService } from "../../notifications/notifications.ts";
import type { createSchedulerService } from "../../../scheduler/service.ts";
import type { RegisteredChannel } from "../../tools/session/session_tools.ts";
import {
  type DaemonState,
  daemonStatePath,
  TIDEPOOL_PORT,
  tidepoolSessionKeyPath,
} from "../../../cli/constants.ts";
import type { MainSessionState } from "../tools/tool_executor.ts";
import {
  isValidatedWhatsAppConfig,
  wireDiscordChannel,
  wireSignalChannel,
  wireTelegramChannel,
  wireWhatsAppChannel,
} from "../channels/channels.ts";
import type {
  DiscordChannelConfig,
  SignalChannelConfig,
  TelegramChannelConfig,
  WhatsAppChannelConfig,
} from "../channels/channels.ts";
import { createLogger as createLoggerFn } from "../../../core/logger/mod.ts";

/** Wrap chat session for Tidepool with secret prompt and tidepool call flag. */
export function wrapChatSessionForTidepool(
  chatSession: ReturnType<typeof createChatSession>,
  isTidepoolCallRef: { value: boolean },
  state: MainSessionState,
  cliSecretPrompt: SecretPromptCallback,
  cliCredentialPrompt: CredentialPromptCallback,
  cliConfirmPrompt: (message: string) => Promise<boolean>,
) {
  return preserveChatSocketBinding(chatSession, {
    ...chatSession,
    get providerName() {
      return chatSession.providerName;
    },
    get modelName() {
      return chatSession.modelName;
    },
    get workspacePath() {
      return chatSession.workspacePath;
    },
    get sessionTaint() {
      return chatSession.sessionTaint;
    },
    get bumpersEnabled() {
      return chatSession.bumpersEnabled;
    },
    executeAgentTurn: (
      ...args: Parameters<typeof chatSession.executeAgentTurn>
    ) => {
      const [, sendEvent] = args;
      isTidepoolCallRef.value = true;
      state.activeSecretPrompt = chatSession.createTidepoolSecretPrompt(
        sendEvent,
      );
      state.activeCredentialPrompt = chatSession.createTidepoolCredentialPrompt(
        sendEvent,
      );
      state.activeConfirmPrompt = chatSession.createTidepoolConfirmPrompt(
        sendEvent,
      );
      return chatSession.executeAgentTurn(...args).finally(
        () => {
          isTidepoolCallRef.value = false;
          state.activeSecretPrompt = cliSecretPrompt;
          state.activeCredentialPrompt = cliCredentialPrompt;
          state.activeConfirmPrompt = cliConfirmPrompt;
        },
      );
    },
  });
}

const sessionKeyLog = createLoggerFn("tidepool-session-key");

/**
 * Read or create the persistent Tidepool session key.
 *
 * The key is stored in its own file (not daemon.json) because
 * daemon.json is deleted on every `triggerfish start`. This allows
 * Tidepool clients to reconnect after daemon restarts with the same
 * `?key=` parameter.
 */
async function resolveSessionKey(): Promise<string> {
  const keyPath = tidepoolSessionKeyPath();
  try {
    const existing = (await Deno.readTextFile(keyPath)).trim();
    if (existing.length > 0) return existing;
  } catch (err) {
    sessionKeyLog.debug("Session key file not found, generating new key", {
      operation: "resolveSessionKey",
      err,
    });
  }
  const newKey = crypto.randomUUID();
  try {
    await Deno.writeTextFile(keyPath, newKey, { mode: 0o600 });
  } catch (err) {
    sessionKeyLog.warn("Session key file write failed", {
      operation: "resolveSessionKey",
      err,
    });
  }
  return newKey;
}

/** Start Tidepool host and register notification channel. */
export async function startTidepoolHost(
  tidepoolChatSession: ReturnType<typeof wrapChatSessionForTidepool>,
  notificationService: ReturnType<typeof createNotificationService>,
  log: ReturnType<typeof createLogger>,
  port = TIDEPOOL_PORT,
  storage?: import("../../../core/storage/provider.ts").StorageProvider,
  canvasStls?: import("../../../tools/tidepool/host/host_types.ts").A2UIHostOptions["canvasStls"],
  configure?: (host: ReturnType<typeof createA2UIHost>) => void,
) {
  const sessionKey = await resolveSessionKey();
  const tidepoolHost = createA2UIHost({
    chatSession: tidepoolChatSession,
    storage,
    canvasStls,
    sessionKey,
    async onAuthenticatedConnect() {
      await notificationService.flushPending("owner" as UserId, {
        sentinelTidepoolOnly: true,
      });
    },
  });
  configure?.(tidepoolHost);
  await tidepoolHost.start(port);
  const tidepoolOrigin = `http://127.0.0.1:${tidepoolHost.port}`;
  const tidepoolUrl = `${tidepoolOrigin}?key=${sessionKey}`;
  log.info("Tidepool host started", {
    operation: "startTidepoolHost",
    url: tidepoolOrigin,
  });

  const state: DaemonState = {
    tidepoolUrl,
    startedAt: new Date().toISOString(),
  };
  try {
    await Deno.writeTextFile(daemonStatePath(), JSON.stringify(state));
  } catch (err) {
    log.warn("Daemon state file write failed", {
      operation: "writeDaemonState",
      err,
    });
  }
  notificationService.registerChannel({
    name: "tidepool",
    // Owner-equivalent local UI (localhost + session key) — always deliverable.
    classification: "RESTRICTED",
    // deno-lint-ignore require-await
    send: async (msg) => {
      if (tidepoolHost.broadcastNotification(msg) === 0) {
        throw new Error("No connected Tidepool notification recipient");
      }
    },
  });
  return tidepoolHost;
}

/** Wrap chat session for CLI WebSocket gateway clients. */
export function wrapChatSessionForGateway(
  chatSession: ReturnType<typeof createChatSession>,
  state: MainSessionState,
  cliSecretPrompt: SecretPromptCallback,
  cliCredentialPrompt: CredentialPromptCallback,
  cliConfirmPrompt: (message: string) => Promise<boolean>,
) {
  return preserveChatSocketBinding(chatSession, {
    ...chatSession,
    get providerName() {
      return chatSession.providerName;
    },
    get modelName() {
      return chatSession.modelName;
    },
    get workspacePath() {
      return chatSession.workspacePath;
    },
    get sessionTaint() {
      return chatSession.sessionTaint;
    },
    get bumpersEnabled() {
      return chatSession.bumpersEnabled;
    },
    executeAgentTurn: (
      content: Parameters<typeof chatSession.executeAgentTurn>[0],
      sendEvent: Parameters<typeof chatSession.executeAgentTurn>[1],
      signal?: Parameters<typeof chatSession.executeAgentTurn>[2],
    ) => {
      state.activeSecretPrompt = chatSession.createTidepoolSecretPrompt(
        sendEvent,
      );
      state.activeCredentialPrompt = chatSession.createTidepoolCredentialPrompt(
        sendEvent,
      );
      state.activeConfirmPrompt = chatSession.createTidepoolConfirmPrompt(
        sendEvent,
      );
      return chatSession.executeAgentTurn(content, sendEvent, signal).finally(
        () => {
          state.activeSecretPrompt = cliSecretPrompt;
          state.activeCredentialPrompt = cliCredentialPrompt;
          state.activeConfirmPrompt = cliConfirmPrompt;
        },
      );
    },
  });
}

/** Start the gateway WebSocket server and register notification channel. */
export async function startGatewayServer(
  gatewayChatSession: ReturnType<typeof wrapChatSessionForGateway>,
  schedulerService: ReturnType<typeof createSchedulerService>,
  enhancedSessionManager: ReturnType<typeof createEnhancedSessionManager>,
  notificationService: ReturnType<typeof createNotificationService>,
  log: ReturnType<typeof createLogger>,
) {
  // Authenticate the control plane: a fresh per-start token plus an Origin
  // allowlist of "null" (native CLI clients send no Origin; browsers always
  // do, so this blocks cross-site WebSocket hijacking).
  const token = await ensureGatewayToken();
  const server = createGatewayServer({
    port: 18789,
    token,
    allowedOrigins: ["null"],
    schedulerService,
    chatSession: gatewayChatSession,
    sessionManager: enhancedSessionManager,
    notificationService,
  });
  const addr = await server.start();
  log.info(`Gateway listening on ${addr.hostname}:${addr.port}`);
  notificationService.registerChannel({
    name: "cli-websocket",
    // Owner-equivalent local control plane (token-authenticated) — always deliverable.
    classification: "RESTRICTED",
    // deno-lint-ignore require-await
    send: async (msg) => {
      if (server.broadcastNotification(msg) === 0) {
        throw new Error("No connected terminal notification recipient");
      }
    },
  });
  return server;
}

const channelLog = createLoggerFn("startup-channels");

/** Wire configured messaging channels (Telegram, Discord, WhatsApp, Signal). */
export async function wireMessageChannels(
  config: TriggerFishConfig,
  chatSession: ReturnType<typeof createChatSession>,
  notificationService: ReturnType<typeof createNotificationService>,
  channelAdapters: Map<string, RegisteredChannel>,
) {
  const channelDeps = { chatSession, notificationService, channelAdapters };
  const telegramConfig = config.channels?.telegram as
    | TelegramChannelConfig
    | undefined;
  if (telegramConfig?.botToken) {
    await wireTelegramChannel(telegramConfig, channelDeps);
  }
  const discordConfig = config.channels?.discord as
    | DiscordChannelConfig
    | undefined;
  if (discordConfig) {
    await wireDiscordChannel(discordConfig, channelDeps);
  }
  const whatsappConfig = config.channels?.whatsapp as
    | WhatsAppChannelConfig
    | undefined;
  if (whatsappConfig && isValidatedWhatsAppConfig(whatsappConfig)) {
    await wireWhatsAppChannel(whatsappConfig, channelDeps);
  } else if (whatsappConfig) {
    channelLog.warn(
      "WhatsApp config present but credentials missing or invalid — skipping channel",
      {
        operation: "wireMessageChannels",
        hasAccessToken: Boolean(whatsappConfig.accessToken),
        hasPhoneNumberId: Boolean(whatsappConfig.phoneNumberId),
        hasVerifyToken: Boolean(whatsappConfig.verifyToken),
      },
    );
  }
  const signalConfig = config.channels?.signal as
    | SignalChannelConfig
    | undefined;
  return signalConfig
    ? wireSignalChannel(signalConfig, channelDeps)
    : { handle: null };
}
