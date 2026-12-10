/**
 * Gateway-side owner trust decision for inbound channel messages.
 *
 * Owner trust (main owner session, source_type OWNER, owner-only tools, no
 * PRE_OUTPUT write-down block, /clear and model commands) is decided here,
 * by the gateway, from the channel's configured owner identity. A channel
 * adapter's `ChannelMessage.isOwner` is never sufficient on its own:
 *
 *   owner  ⇔  configured owner identity matches msg.senderId
 *             AND the adapter did not withhold owner status (isOwner === true)
 *
 * The adapter flag can therefore only LOWER trust, never raise it. The AND
 * (rather than trusting the identity match alone) is deliberate: an
 * adapter's `false` can carry meaning beyond the sender id — Google Chat only
 * sets `true` after verifying an owner-claimed PubSub event against the Chat
 * API, so a matching but unverified sender email must stay non-owner.
 *
 * Default deny: a channel registered without an owner identity yields
 * non-owner for every sender (e.g. Signal, where signal-cli runs as the
 * owner's own account and every inbound message is from someone else).
 *
 * The CLI, Tidepool and the token-authenticated gateway WebSocket are owner
 * by construction: they call `ChatSession.executeAgentTurn` directly over an
 * authenticated local control plane and never pass through this decision.
 *
 * @module
 */

import { createLogger } from "../core/logger/mod.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";
import type { ChannelMessage } from "../channels/types.ts";
import { resolveOwnerStatus } from "../channels/owner_status.ts";

const log = createLogger("channel-owner-trust");

/** Why the gateway granted or withheld owner trust. */
export type ChannelOwnerTrustReason =
  | "owner_identity_matched"
  | "no_owner_claim"
  | "owner_identity_unconfigured"
  | "sender_not_owner";

/** Inputs to the gateway owner trust decision. */
export interface ChannelOwnerTrustInput {
  /** Registered channel type (e.g. "telegram", "signal"). */
  readonly channelType: string;
  /** The message exactly as the adapter produced it. */
  readonly msg: ChannelMessage;
  /**
   * The channel's configured owner identity, in the same platform-native
   * form the adapter writes to `msg.senderId` (Telegram numeric user id as a
   * string, Discord snowflake, WhatsApp `from` phone digits, Google Chat
   * email). Undefined or empty means the channel has no owner.
   */
  readonly ownerSenderId: string | undefined;
}

/** Result of the gateway owner trust decision. */
export interface ChannelOwnerTrustDecision {
  /** True only when the gateway grants owner trust to this message. */
  readonly isOwner: boolean;
  /** Which rule produced the decision (logged with every decision). */
  readonly reason: ChannelOwnerTrustReason;
}

declare const gatewayOwnerTrustDecided: unique symbol;

/**
 * A channel message whose `isOwner` was decided by the gateway. Only
 * `applyChannelOwnerTrust` produces one, so any function that takes this
 * type instead of `ChannelMessage` cannot be handed a raw adapter claim.
 */
export type TrustedChannelMessage = ChannelMessage & {
  readonly [gatewayOwnerTrustDecided]: true;
};

/**
 * Frozen messages the gateway has already decided are non-owner. Re-applying
 * trust to one is a no-op (trust can only be lowered, never raised), so the
 * second enforcement layer keeps its gate without logging the decision twice.
 */
const decidedNonOwnerMessages = new WeakSet<ChannelMessage>();

/** Whether a configured owner identity is present (non-empty). */
function hasOwnerIdentity(ownerSenderId: string | undefined): boolean {
  return ownerSenderId !== undefined && ownerSenderId.length > 0;
}

/**
 * Decide owner trust for an inbound channel message (pure, deterministic).
 *
 * Identity comparison uses `resolveOwnerStatus`, the same string comparison
 * the adapters already use, so sender id normalisation is unchanged.
 */
export function decideChannelOwnerTrust(
  input: ChannelOwnerTrustInput,
): ChannelOwnerTrustDecision {
  const identityMatches = resolveOwnerStatus(
    input.msg.senderId,
    input.ownerSenderId,
  );
  if (input.msg.isOwner !== true) {
    return {
      isOwner: false,
      reason: identityMatches ? "no_owner_claim" : "sender_not_owner",
    };
  }
  if (!hasOwnerIdentity(input.ownerSenderId)) {
    return { isOwner: false, reason: "owner_identity_unconfigured" };
  }
  if (!identityMatches) return { isOwner: false, reason: "sender_not_owner" };
  return { isOwner: true, reason: "owner_identity_matched" };
}

/** Log a gateway owner trust decision with its inputs. */
function logChannelOwnerTrustDecision(
  input: ChannelOwnerTrustInput,
  decision: ChannelOwnerTrustDecision,
): void {
  const fields = {
    operation: "applyChannelOwnerTrust",
    channelType: input.channelType,
    senderId: input.msg.senderId ?? "",
    sessionId: input.msg.sessionId ?? "",
    isGroup: String(input.msg.isGroup === true),
    adapterClaimedOwner: String(input.msg.isOwner === true),
    ownerIdentityConfigured: String(hasOwnerIdentity(input.ownerSenderId)),
    isOwner: String(decision.isOwner),
    reason: decision.reason,
  };
  if (decision.isOwner) {
    log.ext("INFO", "Channel owner trust granted by gateway", fields);
  } else if (input.msg.isOwner === true) {
    log.ext("WARN", "Channel owner claim denied by gateway", fields);
  } else if (decision.reason === "no_owner_claim") {
    log.ext("WARN", "Channel owner identity withheld by adapter", fields);
  } else {
    log.ext("DEBUG", "Channel message routed as non-owner", fields);
  }
}

/** Build the gateway-decided copy of a message (never the adapter object). */
function buildTrustedChannelMessage(
  msg: ChannelMessage,
  decision: ChannelOwnerTrustDecision,
): ChannelMessage {
  if (decision.isOwner) return { ...msg, isOwner: true };
  if (msg.isOwner !== true) return { ...msg, isOwner: false };
  return {
    ...msg,
    isOwner: false,
    sessionTaint: "PUBLIC" as ClassificationLevel,
  };
}

/**
 * Apply the gateway owner trust decision to an inbound channel message.
 *
 * Returns a new frozen message whose `isOwner` is the gateway's decision. A
 * message downgraded from an adapter owner claim also gets PUBLIC
 * `sessionTaint`, matching what adapters set for non-owner senders. Every
 * decision is logged once; a denied or withheld owner claim at WARN. A
 * message this function already decided is non-owner is returned unchanged
 * and not re-logged.
 */
export function applyChannelOwnerTrust(
  input: ChannelOwnerTrustInput,
): TrustedChannelMessage {
  if (decidedNonOwnerMessages.has(input.msg)) {
    return input.msg as TrustedChannelMessage;
  }
  // Read the adapter's fields exactly once, so the decision, the log and
  // the returned message all describe the same values (no accessor tricks).
  const snapshot: ChannelOwnerTrustInput = { ...input, msg: { ...input.msg } };
  const decision = decideChannelOwnerTrust(snapshot);
  logChannelOwnerTrustDecision(snapshot, decision);
  const trusted = Object.freeze(
    buildTrustedChannelMessage(snapshot.msg, decision),
  );
  if (!trusted.isOwner) decidedNonOwnerMessages.add(trusted);
  return trusted as TrustedChannelMessage;
}
