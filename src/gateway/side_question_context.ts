/**
 * Reconstructs committed chat and run context for a side question.
 *
 * @module
 */

import { assignmentRecoveryKey } from "../core/durable_assignment.ts";
import {
  executionTraceSourceVisible,
  isOwnerBoundExecutionTraceSource,
  parseTeamDeliveryTraceSource,
} from "../core/team_delivery_trace_source.ts";
import {
  type ExecutionTraceRole,
  openExecutionTraces,
} from "../core/execution_traces.ts";
import type { MessageStore } from "../core/conversation/mod.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../core/types/classification.ts";
import type { SessionId } from "../core/types/session.ts";
import { teamDeliveryExecutionId } from "./startup/factory/delegated_agent_recovery.ts";

import type {
  SideQuestionContext,
  SideQuestionRun,
} from "./side_question_types.ts";

export async function loadCommittedSideChatContext(
  store: MessageStore | undefined,
  sessionId: string,
  ceiling: ClassificationLevel,
  minimumTaint: ClassificationLevel = "PUBLIC",
): Promise<SideQuestionContext> {
  const visible = [];
  let pending;
  for (const record of await store?.loadActive(sessionId) ?? []) {
    if (record.role === "user") pending = record;
    if (record.role !== "assistant" || record.tool_calls?.length) continue;
    if (pending) visible.push(pending);
    visible.push(record);
    pending = undefined;
  }
  let taint = minimumTaint;
  const context = visible.slice(-12).flatMap(
    (record) => {
      if (!canFlowTo(record.classification, ceiling)) return [];
      taint = maxClassification(taint, record.classification);
      return [{ role: record.role, text: record.content.slice(0, 2000) }];
    },
  );
  return { key: [sessionId, "chat"], taint, ceiling, context };
}

export async function loadCommittedSideRunContext(
  path: string,
  selection: SideQuestionRun,
  owner: string,
  ceiling: ClassificationLevel,
  ownerTaint: ClassificationLevel,
  reopen?: (
    ordinal: number,
    role: ExecutionTraceRole,
    id: string,
  ) => Promise<{ id: string; payload: unknown } | undefined>,
): Promise<SideQuestionContext | undefined> {
  const ownerRun = selection.role === "owner_chat";
  const teamRun = selection.role === "team_delivery";
  const requestedId = ownerRun || teamRun
    ? selection.id.toLowerCase()
    : selection.id;
  const parts = teamRun ? requestedId.split(":") : [requestedId];
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (
    (ownerRun || teamRun) &&
    (parts.length !== (teamRun ? 3 : 1) ||
      !parts.every((part) => uuid.test(part)))
  ) return;
  const [teamId, memberId, deliveryId] = parts;
  const role = selection.role === "team_delivery"
    ? "delegated"
    : selection.role;
  const runKey = ownerRun
    ? assignmentRecoveryKey(owner, requestedId)
    : teamRun
    ? await teamDeliveryExecutionId(
      owner as SessionId,
      memberId as SessionId,
      deliveryId,
    )
    : requestedId;
  const journal = openExecutionTraces(path);
  try {
    const selected = journal.recent(role, runKey, ceiling);
    if (!selected) return;
    const { run, steps } = selected;
    if (
      isOwnerBoundExecutionTraceSource(run.scope.role, run.scope.sourceId) &&
      (!executionTraceSourceVisible(
        run.scope.role,
        run.scope.sourceId,
        owner,
      ) ||
        !canFlowTo("INTERNAL", ceiling))
    ) return;
    if (
      ownerRun &&
      (run.scope.sessionId !== owner || run.scope.sourceId !== requestedId)
    ) return;
    if (teamRun) {
      const source = parseTeamDeliveryTraceSource(run.scope.sourceId);
      if (
        !source || source.sender !== owner || source.teamId !== teamId ||
        source.delivery !== deliveryId || run.scope.sessionId !== memberId ||
        !canFlowTo("INTERNAL", ceiling)
      ) return;
    }
    const visibleScope = ownerRun || teamRun
      ? { ...run.scope, runId: requestedId }
      : run.scope;
    let evidence;
    if (selection.ordinal !== undefined || selection.latestReceipt) {
      const step = selection.ordinal !== undefined
        ? journal.inspect(run.scope, selection.ordinal, ceiling)
        : journal.latestApprovedStep(run.scope, ceiling);
      if (!step || !reopen) return;
      const approved = await reopen(
        step.ordinal,
        role,
        ownerRun ? requestedId : runKey,
      );
      const current = journal.readRun(role, runKey, ceiling);
      if (
        !approved || approved.id !== step.id || !current ||
        current.scope.sessionId !== run.scope.sessionId ||
        current.scope.sourceId !== run.scope.sourceId ||
        current.classification !== run.classification ||
        (selection.latestReceipt &&
          journal.latestApprovedStep(current.scope, ceiling)?.id !== step.id)
      ) return;
      evidence = {
        step: { ...step, scope: visibleScope },
        payload: approved.payload,
      };
    }
    return {
      key: [
        owner,
        "execution-run",
        run.scope.role,
        run.scope.runId,
        run.scope.sessionId,
        run.scope.sourceId ?? "",
        ...(evidence ? [evidence.step.id] : []),
      ],
      taint: maxClassification(
        ownerTaint,
        evidence
          ? maxClassification(run.classification, "INTERNAL")
          : run.classification,
      ),
      ceiling,
      ...(evidence && { receiptOrdinal: evidence.step.ordinal }),
      context: {
        kind: "committed_execution_trace",
        run: { ...run, scope: visibleScope },
        steps: steps.map(({ scope: _scope, ...step }) => step),
        ...(evidence && { evidence }),
      },
    };
  } finally {
    journal.close();
  }
}
