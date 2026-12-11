/**
 * Live team member session registry and message delivery.
 *
 * Tracks orchestrator references and mutable session state for
 * team members so messages can be delivered via executeAgentTurn
 * and taint can be read from live in-memory state.
 *
 * @module
 */

import { withExactToolApprovalRun } from "../../../core/tool_approval_service.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { Result } from "../../../core/types/classification.ts";
import { canFlowTo } from "../../../core/types/classification.ts";
import type { SessionId, SessionState } from "../../../core/types/session.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type {
  Orchestrator,
  ToolDispatchOutcome,
} from "../../../core/types/orchestrator.ts";
import {
  bindLiveExecution,
  type ExecutionTraceApprovedPayload,
  type ExecutionTraceStep,
  openExecutionTraces,
} from "../../../core/execution_traces.ts";
import type { OrchestratorFactory } from "../../../scheduler/service_types.ts";
import {
  TEAM_STORAGE_PREFIX,
  type TeamInstance,
} from "../../../agent/team/types.ts";
import type {
  SpawnedMember,
  SpawnMemberOptions,
} from "../../../agent/team/manager.ts";
import type { EnhancedSessionManager } from "../../sessions.ts";
import { createLogger } from "../../../core/logger/logger.ts";
import { computeContentHash } from "../../../core/session/lineage_serde.ts";
import { withTeamRecoveryStore } from "./team_recovery_store.ts";
import {
  teamDeliveryExecutionId,
  type TeamDeliveryRecovery,
  teamDeliveryTraceSource,
} from "./delegated_agent_recovery.ts";

const log = createLogger("team-wiring");

/** Live state for a single team member session. */
interface LiveMemberSession {
  readonly orchestrator: Orchestrator;
  session: SessionState;
  readonly getTaint: () => ClassificationLevel;
}

/**
 * Registry of live team member sessions.
 *
 * Holds orchestrator references and mutable session state so that
 * messages can be delivered (via executeAgentTurn) and taint can
 * be read from the live in-memory state.
 */
export function createSessionRegistry() {
  const sessions = new Map<string, LiveMemberSession>();

  return {
    register(
      sessionId: SessionId,
      orchestrator: Orchestrator,
      session: SessionState,
      getTaint = () => session.taint,
    ): void {
      sessions.set(sessionId as string, { orchestrator, session, getTaint });
    },

    get(sessionId: SessionId): LiveMemberSession | undefined {
      return sessions.get(sessionId as string);
    },

    remove(sessionId: SessionId): void {
      sessions.delete(sessionId as string);
    },

    clear(): void {
      sessions.clear();
    },
  };
}

/** Build spawnMemberSession that creates + registers sessions. */
export function buildSpawnMemberSession(
  factory: OrchestratorFactory,
  registry: ReturnType<typeof createSessionRegistry>,
  recovery?: {
    readonly path: string;
    readonly profileBinding: string;
    readonly enabled?: () => boolean;
  },
): (options: SpawnMemberOptions) => Promise<SpawnedMember> {
  return async (options: SpawnMemberOptions): Promise<SpawnedMember> => {
    const recoverable = recovery && recovery.enabled?.() !== false &&
      options.recoveryOwner &&
      options.classificationCeiling !== undefined;
    const recoverySessionId = recoverable
      ? crypto.randomUUID() as SessionId
      : undefined;
    const channelId = recoverySessionId
      ? `team-recovery-${recoverySessionId}`
      : `team-member-${options.role}-${crypto.randomUUID()}`;

    log.info("Spawning team member session", {
      operation: "spawnMemberSession",
      role: options.role,
      channelId,
    });

    const { orchestrator, session, getSessionTaint } = await factory.create(
      channelId,
      {
        delegatedKind: "team",
        ceiling: options.classificationCeiling,
        ...(recoverySessionId && { recoverySessionId }),
        systemPromptSections: options.teamRosterPrompt
          ? [options.teamRosterPrompt]
          : undefined,
      },
    );

    if (
      recoverySessionId && recovery && options.recoveryOwner &&
      options.classificationCeiling !== undefined
    ) {
      if (session.id !== recoverySessionId) {
        throw new Error("Trusted team member session could not be created");
      }
      const rosterDigest = await computeContentHash(options.teamRosterPrompt);
      if (
        !withTeamRecoveryStore(recovery.path, (store) =>
          store.registerMember({
            ...options.recoveryOwner!,
            sessionId: recoverySessionId,
            channelId,
            workspaceId: `recovery-${recoverySessionId}`,
            role: options.role,
            model: options.model ?? "default",
            ceiling: options.classificationCeiling!,
            rosterDigest,
            profileBinding: recovery.profileBinding,
          }))
      ) throw new Error("Trusted team member context could not be retained");
    }
    registry.register(session.id, orchestrator, session, getSessionTaint);

    log.info("Team member session spawned", {
      operation: "spawnMemberSession",
      role: options.role,
      sessionId: session.id,
    });

    return {
      sessionId: session.id,
      model: options.model ?? "default",
    };
  };
}

/** Max length for lastOutput stored per member. */
const MAX_LAST_OUTPUT_LENGTH = 500;

/** Regex to strip `<think>...</think>` tags from LLM output. */
const THINK_TAG_REGEX = /<think>[\s\S]*?<\/think>/g;

/** Orphaned `</think>` tags that appear without a matching `<think>`. */
const ORPHAN_THINK_CLOSE_REGEX = /<\/think>/g;

/** Strip thinking tags (paired and orphaned) and leading whitespace from LLM output. */
function stripThinkingTags(output: string): string {
  return output
    .replace(THINK_TAG_REGEX, "")
    .replace(ORPHAN_THINK_CLOSE_REGEX, "")
    .trimStart();
}

/**
 * Update a member's lastOutput and lastActivityAt in persisted team state.
 *
 * Scans all teams in storage to find the member by sessionId, then
 * patches the member record. This is best-effort — failures are logged.
 */
export async function persistMemberOutput(
  storage: StorageProvider,
  sessionId: SessionId,
  output: string,
): Promise<void> {
  const keys = await storage.list(`${TEAM_STORAGE_PREFIX}`);
  for (const key of keys) {
    const raw = await storage.get(key);
    if (!raw) continue;

    const team: TeamInstance = JSON.parse(raw);
    const idx = team.members.findIndex(
      (m) => (m.sessionId as string) === (sessionId as string),
    );
    if (idx === -1) continue;

    const cleaned = stripThinkingTags(output);
    const truncated = cleaned.length > MAX_LAST_OUTPUT_LENGTH
      ? cleaned.slice(0, MAX_LAST_OUTPUT_LENGTH) + "..."
      : cleaned;
    const updated = {
      ...team,
      members: team.members.map((m, i) =>
        i === idx
          ? { ...m, lastOutput: truncated, lastActivityAt: new Date() }
          : m
      ),
    };
    await storage.set(key, JSON.stringify(updated));
    return;
  }
}

/** Resolve the sender's current taint from the registry or session manager. */
export async function resolveSenderTaint(
  senderId: SessionId,
  registry: ReturnType<typeof createSessionRegistry>,
  sessionManager: EnhancedSessionManager,
): Promise<ClassificationLevel | null> {
  const liveSender = registry.get(senderId);
  if (liveSender) return liveSender.session.taint;

  const persisted = await sessionManager.get(senderId);
  return persisted?.taint ?? null;
}

/**
 * Build sendMessage that delivers via executeAgentTurn (fire-and-forget).
 *
 * For messages to team members (in the registry), queues delivery via
 * the orchestrator in the background and returns immediately. The member's
 * lastOutput is updated in storage after the turn completes.
 *
 * For messages to sessions outside the team (e.g. creator notifications),
 * falls back to sessions_send write-down check only.
 */
export function buildSendMessage(
  registry: ReturnType<typeof createSessionRegistry>,
  sessionManager: EnhancedSessionManager,
  storage: StorageProvider,
): (
  fromId: SessionId,
  toId: SessionId,
  content: string,
  recovery?: TeamDeliveryRecovery,
) => Promise<Result<{ readonly delivered: true }, string>> {
  return async (
    fromId: SessionId,
    toId: SessionId,
    content: string,
    recovery?: TeamDeliveryRecovery,
  ): Promise<Result<{ readonly delivered: true }, string>> => {
    const live = recovery?.deliverySession ?? registry.get(toId);

    if (live) {
      const senderTaint = recovery?.senderTaint ?? await resolveSenderTaint(
        fromId,
        registry,
        sessionManager,
      );
      const recipientTaint = recovery ? live.getTaint() : live.session.taint;
      if (senderTaint && !canFlowTo(senderTaint, recipientTaint)) {
        log.warn("Write-down blocked for team member delivery", {
          operation: "sendMessage",
          fromId,
          toId,
          senderTaint,
          targetTaint: recipientTaint,
        });
        return {
          ok: false,
          error:
            `Write-down blocked: ${senderTaint} cannot flow to ${recipientTaint}`,
        };
      }
      if (recovery) {
        if (!senderTaint) {
          return {
            ok: false,
            error: "Trusted team delivery sender is unavailable.",
          };
        }
        const targetClassification = recovery.targetClassification ??
          recipientTaint;
        if (
          recovery.signal?.aborted ||
          !canFlowTo(recipientTaint, targetClassification)
        ) {
          return {
            ok: false,
            error: "Trusted team delivery is no longer in scope.",
          };
        }
        const executionId = await teamDeliveryExecutionId(
          fromId,
          toId,
          recovery.deliveryId,
        );
        const runRecovery = (
          options: Parameters<Orchestrator["executeAgentTurn"]>[0],
          resume?: { resumePaused: true },
        ) =>
          withExactToolApprovalRun(
            { runId: executionId, sessionId: toId },
            () => recovery.run(executionId, live.orchestrator, options, resume),
          );
        const scope = recovery.trace
          ? {
            role: "delegated" as const,
            runId: executionId,
            sessionId: toId,
            sourceId: teamDeliveryTraceSource(
              fromId,
              recovery.trace.teamId,
              recovery.deliveryId,
            ),
            classification: targetClassification,
          }
          : undefined;
        const unavailableTrace = {
          ok: false as const,
          error: "The trusted team delivery trace is unavailable.",
        };
        const terminalTraceError = (
          saved: ReturnType<ReturnType<typeof openExecutionTraces>["readRun"]>,
        ) => {
          if (!saved) return;
          if (
            saved.scope.sessionId !== scope?.sessionId ||
            saved.scope.sourceId !== scope?.sourceId ||
            !canFlowTo(saved.classification, targetClassification)
          ) return unavailableTrace;
          if (saved.operatorCancelled) {
            return { ok: false as const, error: "Run cancelled by operator." };
          }
          if (saved.status === "completed") {
            return {
              ok: false as const,
              error: "This execution already finished.",
            };
          }
        };
        if (recovery.trace?.durable && scope) {
          const trace = openExecutionTraces(recovery.trace.path);
          let active: ReturnType<typeof bindLiveExecution> | undefined;
          try {
            const receipt = trace.admit(scope);
            if (!receipt) return unavailableTrace;
            const stopped = terminalTraceError(receipt);
            if (stopped) return stopped;
            active = bindLiveExecution(
              recovery.trace.path,
              scope,
              recovery.signal,
              targetClassification,
            );
            const result = await runRecovery({
              session: live.session,
              message: content,
              targetClassification,
              signal: active.signal,
              workerBoundary: trace.workerBoundary(scope, targetClassification),
              onToolDispatchOutcome: (entry) => {
                trace.appendNext(scope, entry, entry.approvedPayload);
              },
            }, recovery.resumePaused ? { resumePaused: true } : undefined);
            if (active.cancelled) {
              return {
                ok: false as const,
                error: "Run cancelled by operator.",
              };
            }
            if (!result.ok) return result;
            if (recovery.authorizeScope && !await recovery.authorizeScope()) {
              return {
                ok: false,
                error: "Trusted team delivery is no longer in scope.",
              };
            }
            trace.finish(scope, "completed", live.getTaint());
            return { ok: true, value: { delivered: true } };
          } finally {
            active?.release();
            trace.close();
          }
        }
        if (recovery.trace && scope) {
          const traces = openExecutionTraces(recovery.trace.path);
          try {
            const stopped = terminalTraceError(
              traces.readRun("delegated", executionId, "RESTRICTED"),
            );
            if (stopped) return stopped;
          } finally {
            traces.close();
          }
        }
        let admittedAt = Date.now();
        const dispatches: {
          step: Omit<ExecutionTraceStep, "ordinal">;
          recordedAt: number;
          payload?: ExecutionTraceApprovedPayload;
        }[] = [];
        const retainDispatch = (
          entry: ToolDispatchOutcome,
          recordedAt: number,
        ) => {
          if (dispatches.length <= 1000) {
            admittedAt = Math.min(admittedAt, recordedAt);
            dispatches.push({
              step: {
                tool: entry.tool,
                classification: entry.classification,
                outcome: entry.outcome,
              },
              recordedAt,
              payload: entry.approvedPayload,
            });
          }
        };
        const result = await runRecovery({
          session: live.session,
          message: content,
          targetClassification,
          signal: recovery.signal,
          ...(recovery.trace && {
            onToolDispatchOutcome: (entry: ToolDispatchOutcome) =>
              retainDispatch(entry, Date.now()),
            onRestoredToolResult: retainDispatch,
          }),
        });
        if (!result.ok) return result;
        if (recovery.authorizeScope && !await recovery.authorizeScope()) {
          return {
            ok: false,
            error: "Trusted team delivery is no longer in scope.",
          };
        }
        if (
          recovery.trace && scope && dispatches.length &&
          !recovery.signal?.aborted
        ) {
          try {
            const traces = openExecutionTraces(recovery.trace.path);
            try {
              traces.recordCompletedRun(
                scope,
                dispatches,
                admittedAt,
                live.getTaint(),
              );
            } finally {
              traces.close();
            }
          } catch {
            log.warn("Completed team delivery trace could not be recorded.");
          }
        }
        if (!recovery.deliverySession) {
          await persistMemberOutput(storage, toId, result.value.response);
        }
        return { ok: true, value: { delivered: true } };
      }

      log.info("Queuing message delivery to team member", {
        operation: "sendMessage",
        fromId,
        toId,
        senderTaint,
        targetTaint: live.session.taint,
        contentLength: content.length,
      });

      live.orchestrator.executeAgentTurn({
        session: live.session,
        message: content,
        targetClassification: live.session.taint,
      })
        .then(async (result) => {
          if (!result.ok) {
            log.error("Team member message processing failed", {
              operation: "sendMessage",
              toId,
              err: result.error,
            });
            return;
          }
          await persistMemberOutput(storage, toId, result.value.response);
        })
        .catch((err) => {
          log.error("Team member message delivery threw", {
            operation: "sendMessage",
            toId,
            err,
          });
        });

      return { ok: true, value: { delivered: true } };
    }

    if (recovery) {
      return {
        ok: false,
        error: "The trusted team delivery target is not active.",
      };
    }
    log.info("Routing message to external session via sessionManager", {
      operation: "sendMessage",
      fromId,
      toId,
    });
    // sessionsSend resolves the target session and derives its taint
    // internally — missing targets and write-downs both fail closed.
    return sessionManager.sessionsSend(fromId, toId, content);
  };
}
