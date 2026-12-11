/**
 * Turn execution and taint management for chat sessions.
 *
 * Contains the mutable session state interface, taint resolution and
 * escalation helpers, orchestrator config assembly, mutex acquisition,
 * and the owner/non-owner turn runners.
 *
 * @module
 */

import type { ProcessMessageOptions } from "../core/types/orchestrator.ts";
import { withExactToolApprovalRun } from "../core/tool_approval_service.ts";
import { assignmentRecoveryKey } from "../core/durable_assignment.ts";
import {
  type ExecutionTraceScope,
  openExecutionTraces,
} from "../core/execution_traces.ts";
import type { ToolDispatchOutcome } from "../core/types/orchestrator.ts";
import type {
  Orchestrator,
  OrchestratorConfig,
} from "../agent/orchestrator/orchestrator.ts";
import type { SessionState } from "../core/types/session.ts";
import { updateTaint } from "../core/types/session.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import type { MessageContent } from "../core/image/content.ts";
import type { ChannelAdapter, ChannelMessage } from "../channels/types.ts";
import type { UserSessionManager } from "../channels/user_sessions.ts";
import type {
  ChatEvent,
  ChatEventSender,
  ChatSessionConfig,
} from "./chat_types.ts";
import { buildSendEvent } from "./chat_event_sender.ts";
import { filterToolsForRole } from "./tools/defs/role_filter.ts";
import { createLogger } from "../core/logger/mod.ts";
import type { AgentRecoveryExecutor } from "../core/agent_recovery.ts";

const log = createLogger("chat-turn-execution");

// ─── Mutable chat session state ─────────────────────────────────────────────

/** Mutable state shared across chat session helpers via parameter passing. */
export interface ChatSessionMutableState {
  activeSend: ChatEventSender | null;
  ownerCompactionActive?: boolean;
  activeSessionId: string;
  activeNonOwnerCeiling: ClassificationLevel | null;
  mutex: Promise<void>;
  /** Owner session ID. Updated only by `clear()` when the session rotates. */
  ownerSessionId: string;
  /**
   * Shared owner-turn flag read outside the orchestrator (owner persona
   * memory, plugin tools). Written only under the turn mutex, together with
   * `activeSessionId`, so it always equals
   * `activeSessionId === ownerSessionId` for the running turn.
   */
  readonly ownerTurnRef?: { value: boolean };
  readonly sessionStates: Map<string, SessionState>;
}

// ─── Taint helpers ──────────────────────────────────────────────────────────

/** Resolve the current taint level for the active session. */
export function resolveSessionTaint(
  state: ChatSessionMutableState,
  ownerGetTaint: (() => ClassificationLevel) | undefined,
): ClassificationLevel {
  if (state.activeSessionId === state.ownerSessionId && ownerGetTaint) {
    return ownerGetTaint();
  }
  return state.sessionStates.get(state.activeSessionId)?.taint ?? "PUBLIC";
}

/** Escalate taint for the active session and emit a taint_changed event. */
export function applyTaintEscalation(
  state: ChatSessionMutableState,
  level: ClassificationLevel,
  reason: string,
  ownerGetTaint: (() => ClassificationLevel) | undefined,
  ownerEscalateTaint:
    | ((level: ClassificationLevel, reason: string) => void)
    | undefined,
): void {
  const prevTaint = resolveSessionTaint(state, ownerGetTaint);
  if (state.activeSessionId === state.ownerSessionId && ownerEscalateTaint) {
    ownerEscalateTaint(level, reason);
  } else {
    const s = state.sessionStates.get(state.activeSessionId);
    if (s) {
      state.sessionStates.set(
        state.activeSessionId,
        updateTaint(s, level, reason),
      );
    }
  }
  const newTaint = resolveSessionTaint(state, ownerGetTaint);
  if (newTaint !== prevTaint && state.activeSend) {
    state.activeSend({ type: "taint_changed", level: newTaint });
  }
}

// ─── Orchestrator config assembly ───────────────────────────────────────────

/** Assemble the OrchestratorConfig from ChatSessionConfig and taint closures. */
export function assembleOrchestratorConfig(
  config: ChatSessionConfig,
  state: ChatSessionMutableState,
  getSessionTaint: () => ClassificationLevel,
  escalateTaint: (level: ClassificationLevel, reason: string) => void,
): OrchestratorConfig {
  return {
    hookRunner: config.hookRunner,
    providerRegistry: config.providerRegistry,
    getGenerationConnections: config.getGenerationConnections,
    publishGeneratedMesh: config.publishGeneratedMesh,
    spinePath: config.spinePath,
    tools: config.tools,
    getExtraTools: config.getExtraTools,
    configureToolCall: config.configureToolCall,
    getExtraSystemPromptSections: config.getExtraSystemPromptSections,
    toolExecutor: config.toolExecutor,
    onEvent: (event) => {
      if (!state.activeSend) return;
      const evt = event as ChatEvent;
      if (evt.type === "response") {
        state.activeSend({ ...evt, taint: getSessionTaint() });
      } else {
        state.activeSend(evt);
      }
    },
    compactorConfig: config.compactorConfig,
    systemPromptSections: config.systemPromptSections,
    getOfferedToolPrompt: config.getOfferedToolPrompt,
    planManager: config.planManager,
    enableStreaming: config.enableStreaming,
    getEnableStreaming: config.getEnableStreaming,
    replyReviewer: config.replyReviewer,
    debug: config.debug,
    getDebug: config.getDebug,
    visionProvider: config.visionProvider,
    getVisionProvider: config.getVisionProvider,
    toolClassifications: config.toolClassifications,
    integrationClassifications: config.integrationClassifications,
    classifyGitHubRepo: config.classifyGitHubRepo,
    getSessionTaint,
    escalateTaint,
    isToolSessionCurrent: (id) => state.activeSessionId === id,
    isOwnerSession: () => state.activeSessionId === state.ownerSessionId,
    getNonOwnerCeiling: () => state.activeNonOwnerCeiling,
    pathClassifier: config.pathClassifier,
    domainClassifier: config.domainClassifier,
    toolFloorRegistry: config.toolFloorRegistry,
    getWorkingDirectory: config.getWorkingDirectory,
    getWorkspacePath: config.getWorkspacePath,
    secretStore: config.secretStore,
    getActiveSkillContext: config.getActiveSkillContext,
    filterTools: filterToolsForRole,
    messageStore: config.messageStore,
    lineageStore: config.lineageStore,
    checkBumpersBlock: config.checkBumpersBlock,
  };
}

// ─── Mutex acquisition ──────────────────────────────────────────────────────

/** Acquire the promise-chain mutex, returning a release function. */
export async function acquireTurnMutex(
  state: ChatSessionMutableState,
  signal?: AbortSignal,
): Promise<() => void> {
  signal?.throwIfAborted();
  const prev = state.mutex;
  let release: () => void;
  state.mutex = new Promise<void>((r) => {
    release = r;
  });
  if (!signal) {
    await prev;
    return release!;
  }
  let abort!: () => void;
  const cancellation = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([prev, cancellation]);
    return release!;
  } catch (error) {
    // Preserve queue ordering while releasing the canceled reservation.
    void prev.then(release!);
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// ─── Error helper ───────────────────────────────────────────────────────────

/** Send an orchestrator error result to the event sender if not aborted. */
export function sendTurnErrorIfNotAborted(
  sendEvent: ChatEventSender,
  err: unknown,
  signal?: AbortSignal,
): void {
  if (!signal?.aborted) {
    const msg = err instanceof Error ? err.message : String(err);
    sendEvent({ type: "error", message: msg });
  }
}

// ─── Owner turn execution ───────────────────────────────────────────────────

/** Orchestrate a single owner agent turn under the mutex. */
export async function orchestrateOwnerAgentTurn(
  state: ChatSessionMutableState,
  orchestrator: Orchestrator,
  getSession: () => SessionState,
  content: MessageContent,
  targetClassification: ClassificationLevel,
  sendEvent: ChatEventSender,
  signal?: AbortSignal,
  recovery?: {
    readonly id: string;
    readonly run: AgentRecoveryExecutor;
    readonly resumePaused?: boolean;
    readonly tracePath?: string;
    readonly getTaint?: () => ClassificationLevel;
  },
  refreshCommittedHistory?: ProcessMessageOptions["refreshCommittedHistory"],
  onReplyChunk?: ProcessMessageOptions["onReplyChunk"],
  input?: {
    admit?: () => void | Promise<void | false | string>;
    workerResultId?: string;
    queuedPromptId?: string;
    readChatResults?: () => Promise<import("../core/conversation/chat_results.ts").ChatResults | undefined>;
    triggerInput?: ProcessMessageOptions["triggerInput"];
  },
): Promise<void> {
  const release = await acquireTurnMutex(state, signal);
  state.ownerCompactionActive = !recovery &&
    refreshCommittedHistory !== undefined;
  let response: ChatEvent | undefined;
  state.activeSend = recovery
    ? (event) => {
      if (event.type === "response") response = event;
      else if (event.type === "chat_message_saved" && event.role === "assistant" && response?.type === "response") {
        response = { ...response, messageId: event.messageId, ...(event.feedbackId && { feedbackId: event.feedbackId }) };
      } else if (event.type !== "response_chunk") sendEvent(event);
    }
    : sendEvent;
  state.activeSessionId = state.ownerSessionId;
  let trace: ReturnType<typeof openExecutionTraces> | undefined;
  try {
    const admitted = await input?.admit?.();
    if (admitted === false) return;
    const owner = getSession();
    const scope: ExecutionTraceScope | undefined = recovery?.tracePath
      ? {
        role: "owner_chat",
        runId: assignmentRecoveryKey(owner.id, recovery.id),
        sourceId: recovery.id,
        sessionId: owner.id,
      }
      : undefined;
    if (scope && recovery?.tracePath) {
      try {
        trace = openExecutionTraces(recovery.tracePath);
        if (!trace.admit(scope)) {
          trace.close();
          trace = undefined;
        }
      } catch {
        trace?.close();
        trace = undefined;
        log.warn("Owner execution trace could not be admitted");
      }
    }
    const options = {
      session: owner,
      ...(typeof admitted === "string" && { savedUserMessageId: admitted }),
      message: content,
      targetClassification,
      signal,
      ...(!recovery && { refreshCommittedHistory, onReplyChunk, readChatResults: input?.readChatResults, triggerInput: input?.triggerInput, queuedPromptId: input?.queuedPromptId, workerResultId: input?.workerResultId }),
      ...(scope && trace && {
        onToolDispatchOutcome: (entry: ToolDispatchOutcome) =>
          trace?.appendNext(scope, entry, entry.approvedPayload),
      }),
    };
    const result = recovery
      ? await withExactToolApprovalRun({
        sessionId: owner.id,
        runId: assignmentRecoveryKey(owner.id, recovery.id),
      }, () =>
        recovery.run(
          recovery.id,
          orchestrator,
          options,
          recovery.resumePaused ? { resumePaused: true } : undefined,
        ))
      : await orchestrator.executeAgentTurn(options);
    if (result.ok && scope && trace) {
      try {
        trace.finish(scope, "completed", recovery?.getTaint?.() ?? owner.taint);
      } catch {
        log.warn("Owner execution trace could not be finalized");
      }
    }
    if (result.ok && response && !signal?.aborted) sendEvent(response);
    if (!result.ok && !signal?.aborted) {
      sendEvent({ type: "error", message: result.error });
    }
  } catch (err: unknown) {
    sendTurnErrorIfNotAborted(sendEvent, err, signal);
  } finally {
    trace?.close();
    state.ownerCompactionActive = false;
    state.activeSend = null;
    state.activeSessionId = state.ownerSessionId;
    release();
  }
}

// ─── Non-owner turn helpers ─────────────────────────────────────────────────

/** Resolve the non-owner classification ceiling for a sender. */
export function resolveNonOwnerCeiling(
  userSessions: UserSessionManager,
  effectiveSenderId: string,
): ClassificationLevel | null {
  return userSessions.hasExplicitClassification(effectiveSenderId)
    ? userSessions.getClassification(effectiveSenderId)
    : null;
}

/** Persist updated session state back to the user session manager after a turn. */
export function persistNonOwnerSession(
  state: ChatSessionMutableState,
  userSessions: UserSessionManager,
  channelType: string,
  effectiveSenderId: string,
  userSessionId: string,
): void {
  const updated = state.sessionStates.get(userSessionId);
  if (updated) {
    userSessions.updateSession(channelType, effectiveSenderId, updated);
  }
}

// ─── Non-owner turn execution ───────────────────────────────────────────────

/** Internal per-channel state needed for non-owner turn execution. */
export interface TurnChannelState {
  readonly userSessions: UserSessionManager;
  readonly adapter: ChannelAdapter;
  readonly channelName: string;
}

/** Orchestrate a single non-owner agent turn under the mutex. */
export async function orchestrateNonOwnerAgentTurn(
  state: ChatSessionMutableState,
  orchestrator: Orchestrator,
  msg: ChannelMessage,
  channelType: string,
  channelState: TurnChannelState,
  signal?: AbortSignal,
): Promise<void> {
  const senderId = msg.senderId ?? "";
  const effectiveSenderId = senderId || "unknown";
  const userSessions = channelState.userSessions;
  const userCls = userSessions.getClassification(effectiveSenderId);
  const group = msg.isGroup && msg.groupId
    ? msg.groupClassification
    : undefined;
  if (group && !canFlowTo(group, userCls)) return;
  const target = group ?? userCls;
  // A classified group has its own audience and conversation history.
  const conversation = group
    ? JSON.stringify([channelType, msg.groupId])
    : channelType;
  const release = await acquireTurnMutex(state);
  const userSession = userSessions.getOrCreate(conversation, effectiveSenderId);
  const userSessionId = userSession.id as string;
  const taintedSession = updateTaint(
    userSession,
    target,
    `Non-owner classification: ${target}`,
  );
  log.warn("Non-owner taint applied", {
    operation: "updateTaint",
    sessionId: userSessionId,
    classification: target,
    resultTaint: taintedSession.taint,
  });
  state.sessionStates.set(userSessionId, taintedSession);
  const sendEvent = buildSendEvent(
    channelState.adapter,
    channelState.channelName,
    msg,
    () =>
      !group ||
      canFlowTo(
        state.sessionStates.get(userSessionId)?.taint ?? "RESTRICTED",
        group,
      ),
  );
  state.activeSend = sendEvent;
  state.activeSessionId = userSessionId;
  if (state.ownerTurnRef) state.ownerTurnRef.value = false;
  state.activeNonOwnerCeiling =
    userSessions.hasExplicitClassification(effectiveSenderId) ? target : null;

  try {
    const result = await orchestrator.executeAgentTurn({
      session: taintedSession,
      message: msg.content,
      targetClassification: target,
      signal,
    });
    if (!result.ok && !signal?.aborted) {
      sendEvent({ type: "error", message: result.error });
    }
  } catch (err: unknown) {
    sendTurnErrorIfNotAborted(sendEvent, err, signal);
  } finally {
    persistNonOwnerSession(
      state,
      userSessions,
      conversation,
      effectiveSenderId,
      userSessionId,
    );
    state.activeSend = null;
    state.activeSessionId = state.ownerSessionId;
    if (state.ownerTurnRef) state.ownerTurnRef.value = true;
    state.activeNonOwnerCeiling = null;
    release();
  }
}

/** @deprecated Use orchestrateOwnerAgentTurn instead */
export const runOwnerAgentTurn = orchestrateOwnerAgentTurn;

/** @deprecated Use orchestrateNonOwnerAgentTurn instead */
export const runNonOwnerAgentTurn = orchestrateNonOwnerAgentTurn;
