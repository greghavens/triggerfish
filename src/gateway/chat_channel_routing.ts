/**
 * Channel message routing and registration for chat sessions.
 *
 * Manages per-channel state (user sessions, adapters, rate limiters)
 * and routes incoming messages to owner or non-owner turn handlers.
 *
 * @module
 */

import { isChatModelCommand } from "./chat_models.ts";
import { createLogger } from "../core/logger/mod.ts";
import type { Orchestrator } from "../agent/orchestrator/orchestrator.ts";
import type { SessionState } from "../core/types/session.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";
import type { ChannelAdapter, ChannelMessage } from "../channels/types.ts";
import {
  createUserSessionManager,
  parseUserOverrides,
} from "../channels/user_sessions.ts";
import type { UserSessionManager } from "../channels/user_sessions.ts";
import { createUserRateLimiter } from "../channels/rate_limiter.ts";
import type { UserRateLimiter } from "../channels/rate_limiter.ts";
import type {
  ChannelRegistrationConfig,
  ChatEventSender,
  ChatSessionConfig,
} from "./chat_types.ts";
import { buildSendEvent } from "./chat_event_sender.ts";
import {
  enforceNonOwnerAccessControl,
  preloadPairedUsers,
} from "./chat_access_control.ts";
import {
  orchestrateNonOwnerAgentTurn,
  orchestrateOwnerAgentTurn,
} from "./chat_turn_execution.ts";
import type { ChatSessionMutableState } from "./chat_turn_execution.ts";
import { applyChannelOwnerTrust } from "./channel_owner_trust.ts";

const chatLog = createLogger("chat");

/** Internal per-channel state tracked by ChatSession. */
export interface ChannelState {
  readonly userSessions: UserSessionManager;
  readonly adapter: ChannelAdapter;
  readonly channelName: string;
  readonly respondToUnclassified: boolean;
  readonly pairing: boolean;
  readonly pairingClassification: ClassificationLevel;
  readonly rateLimiter?: UserRateLimiter;
  /** Configured owner identity; absent means no sender is the owner. */
  readonly ownerSenderId?: string;
}

/** Build a ChannelState from registration config and persist it. */
export async function registerChannelState(
  channelStates: Map<string, ChannelState>,
  pairingService: ChatSessionConfig["pairingService"],
  channelType: string,
  channelConfig: ChannelRegistrationConfig,
): Promise<void> {
  // Re-registration (a channels config reload) keeps every open session and
  // its taint; only sessions opened later start under the new settings.
  const mgr = createUserSessionManager({
    channelDefault: channelConfig.classification,
    userOverrides: parseUserOverrides(channelConfig.userClassifications),
  }, { inheritSessionsFrom: channelStates.get(channelType)?.userSessions });
  const pairingCls = channelConfig.pairingClassification ??
    "INTERNAL" as ClassificationLevel;
  if (channelConfig.pairing) {
    await preloadPairedUsers(pairingService, channelType, mgr, pairingCls);
  }
  const rateLimiter = channelConfig.nonOwnerRateLimit
    ? createUserRateLimiter(channelConfig.nonOwnerRateLimit)
    : undefined;
  channelStates.set(channelType, {
    userSessions: mgr,
    adapter: channelConfig.adapter,
    channelName: channelConfig.channelName,
    respondToUnclassified: channelConfig.respondToUnclassified ?? true,
    pairing: channelConfig.pairing ?? false,
    pairingClassification: pairingCls,
    rateLimiter,
    ownerSenderId: channelConfig.ownerSenderId,
  });
}

/** Route a channel message to the owner or non-owner turn handler. */
export async function routeChannelMessage(
  state: ChatSessionMutableState,
  orchestrator: Orchestrator,
  getSession: () => SessionState,
  ownerTargetClassification: ClassificationLevel,
  channelStates: Map<string, ChannelState>,
  pairingService: ChatSessionConfig["pairingService"],
  inbound: ChannelMessage,
  channelType: string,
  signal?: AbortSignal,
  modelCommand?: (
    content: string,
    send: ChatEventSender,
    signal?: AbortSignal,
  ) => Promise<void>,
): Promise<void> {
  const channelState = channelStates.get(channelType);
  if (!channelState) {
    chatLog.error("Channel config not registered for routing", {
      operation: "routeChannelMessage",
      channelType,
    });
    return;
  }
  // Owner trust is the gateway's decision from the configured owner
  // identity; the adapter's isOwner can only lower it, never raise it.
  const msg = applyChannelOwnerTrust({
    channelType,
    msg: inbound,
    ownerSenderId: channelState.ownerSenderId,
  });

  if (
    typeof msg.content === "string" &&
    /^\/connect(?:\s|$)/.test(msg.content.trim())
  ) {
    if (msg.isOwner === true) {
      buildSendEvent(channelState.adapter, channelState.channelName, msg)({
        type: "error",
        message:
          "Use Tidepool owner chat or triggerfish dive to configure model providers.",
      });
    }
    return;
  }

  if (typeof msg.content === "string" && isChatModelCommand(msg.content)) {
    if (msg.isOwner === true && modelCommand) {
      await modelCommand(
        msg.content,
        buildSendEvent(channelState.adapter, channelState.channelName, msg),
        signal,
      );
    }
    return;
  }

  // Default-deny: owner routing requires the gateway's positive decision.
  if (msg.isOwner === true) {
    return orchestrateOwnerAgentTurn(
      state,
      orchestrator,
      getSession,
      msg.content,
      ownerTargetClassification,
      buildSendEvent(channelState.adapter, channelState.channelName, msg),
      signal,
    );
  }

  const senderId = msg.senderId ?? "";
  const effectiveSenderId = senderId || "unknown";
  if (
    channelState.rateLimiter &&
    !channelState.rateLimiter.isAllowed(effectiveSenderId)
  ) {
    chatLog.warn("Rate limit exceeded for non-owner sender", {
      operation: "routeChannelMessage",
      channelType,
      senderId: effectiveSenderId,
    });
    return;
  }

  const allowed = await enforceNonOwnerAccessControl(
    msg,
    channelType,
    senderId,
    channelState,
    pairingService,
  );
  if (!allowed) return;

  // The shared owner-turn flag is flipped inside the turn mutex, together
  // with activeSessionId (see orchestrateNonOwnerAgentTurn).
  await orchestrateNonOwnerAgentTurn(
    state,
    orchestrator,
    msg,
    channelType,
    channelState,
    signal,
  );
}
