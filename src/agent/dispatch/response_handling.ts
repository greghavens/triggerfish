/**
 * Final response handling and PRE_OUTPUT hook evaluation.
 *
 * Evaluates the PRE_OUTPUT policy hook and assembles the final
 * ProcessMessageResult. Re-exports response quality classification
 * and recovery nudge functions for backward compatibility.
 *
 * @module
 */

import { SOURCE_ANSWER_REDACTED } from "./source_bound_turn.ts";
import type {
  ClassificationLevel,
  Result,
} from "../../core/types/classification.ts";
import type { SessionState } from "../../core/types/session.ts";
import type {
  HistoryEntry,
  OrchestratorConfig,
  ProcessMessageResult,
} from "../orchestrator/orchestrator_types.ts";
import type {
  OrchestratorState,
  TokenAccumulator,
} from "../orchestrator/orchestrator.ts";
import {
  classifyResponseQuality,
  detectRepetition,
  FALLBACK_RESPONSE,
} from "./response_quality.ts";
import { createLogger } from "../../core/logger/mod.ts";

const log = createLogger("orchestrator");

// ─── PRE_OUTPUT hook ─────────────────────────────────────────────────────────

/** Fire PRE_OUTPUT hook and return the result. */
export async function evaluatePreOutputHook(
  config: OrchestratorConfig,
  session: SessionState,
  responseText: string,
  targetClassification: ClassificationLevel,
  protectAudit = false,
): Promise<Result<void, string>> {
  const outputTaint = config.getSessionTaint?.() ?? session.taint;
  const outputSession = outputTaint !== session.taint
    ? { ...session, taint: outputTaint }
    : session;
  const isOwnerOutput = config.isOwnerSession !== undefined &&
    config.isOwnerSession();
  const effectiveTarget = isOwnerOutput ? outputTaint : targetClassification;

  log.debug("Evaluating PRE_OUTPUT hook", {
    operation: "evaluatePreOutputHook",
    outputTaint,
    targetClassification: effectiveTarget,
  });
  const result = await config.hookRunner.evaluateHook("PRE_OUTPUT", {
    session: outputSession,
    input: {
      content: responseText,
      target_classification: effectiveTarget,
    },
    ...(protectAudit && {
      auditInput: { target_classification: effectiveTarget },
    }),
  });
  if (!result.allowed) {
    log.warn("PRE_OUTPUT hook blocked response", {
      operation: "evaluatePreOutputHook",
      outputTaint,
      targetClassification: effectiveTarget,
      ruleId: result.ruleId,
      ...(!protectAudit && { message: result.message }),
    });
    return {
      ok: false,
      error: protectAudit
        ? "Output blocked by policy"
        : result.message ?? "Output blocked by policy",
    };
  }
  return { ok: true, value: undefined };
}

// ─── Final response handling ─────────────────────────────────────────────────

/** Structured mode preserves valid JSON even when records share repeated fields. */
function isStructuredJsonResponse(content: string): boolean {
  const json = content.trim().replace(
    /^```(?:json)?\s*([\s\S]*?)\s*```$/i,
    "$1",
  );
  if (!json.startsWith("{") && !json.startsWith("[")) return false;
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
}

/** Handle the final text response (no tool calls). */
export async function deliverFinalResponse(
  finalText: string,
  completion: {
    content: string;
    reasoning?: string;
    publishBufferedChunks?: boolean;
    provider?: string;
    responseFeedback?: import("../../core/types/llm.ts").ResponseFeedbackRef;
    model?: string;
  },
  hasTools: boolean,
  emptyNudgeCount: number,
  state: OrchestratorState,
  session: SessionState,
  history: HistoryEntry[],
  targetClassification: ClassificationLevel,
  tokens: TokenAccumulator,
  persistResponse = true,
  signal?: AbortSignal,
): Promise<Result<ProcessMessageResult, string> | null> {
  const { isEmptyOrJunk, isLeakedIntent, hasTrailingIntent, isDenseNarration } =
    classifyResponseQuality({
      finalText,
      hasTools,
      allowJsonResponse: state.config.allowJsonResponse,
    });
  const isJunkFinal = finalText.length === 0 || isEmptyOrJunk ||
    isLeakedIntent || isDenseNarration ||
    (hasTrailingIntent && emptyNudgeCount >= 2);

  const structured = state.config.allowJsonResponse === true &&
    isStructuredJsonResponse(finalText);
  const deduped = structured ? null : detectRepetition(finalText);
  const responseText = isJunkFinal && emptyNudgeCount >= 2
    ? FALLBACK_RESPONSE
    : deduped ?? finalText;

  const hookResult = await evaluatePreOutputHook(
    state.config,
    session,
    responseText,
    targetClassification,
    !persistResponse || completion.publishBufferedChunks !== undefined,
  );
  if (!hookResult.ok) {
    return { ok: false, error: hookResult.error };
  }

  let reasoning = completion.reasoning;
  if (reasoning && completion.publishBufferedChunks !== undefined) {
    const reasoningAllowed = await evaluatePreOutputHook(
      state.config,
      session,
      reasoning,
      targetClassification,
      true,
    );
    // A rule may match only when bytes from both visible streams are joined.
    if (
      !reasoningAllowed.ok ||
      !(await evaluatePreOutputHook(
        state.config,
        session,
        reasoning + responseText,
        targetClassification,
        true,
      )).ok
    ) reasoning = undefined;
  }
  if (signal?.aborted) {
    return { ok: false, error: "Operation cancelled by user" };
  }
  if (
    state.sourceBoundTurn?.active && !await state.sourceBoundTurn.authorize()
  ) {
    return { ok: false, error: "The current tool source is unavailable." };
  }
  if (completion.publishBufferedChunks) {
    if (reasoning) {
      state.emit({ type: "reasoning_chunk", text: reasoning, done: true });
    }
    if (responseText) {
      state.emit({ type: "response_chunk", text: responseText, done: false });
    }
    state.emit({ type: "response_chunk", text: "", done: true });
  }
  const image = persistResponse && !state.sourceBoundTurn?.active ? state.imageGeneration?.accepted : undefined;
  if (!image) state.emit({ type: "response", text: responseText });
  history.push({
    role: "assistant",
    content: responseText.length > 0 ? responseText : completion.content,
  });
  if (!persistResponse) {
    if (state.sourceBoundTurn?.active) {
      state.histories.get(session.id)?.push({
        role: "assistant",
        content: SOURCE_ANSWER_REDACTED,
      });
      await state.config.messageStore?.append({
        session_id: session.id,
        role: "assistant",
        content: SOURCE_ANSWER_REDACTED,
        classification: state.config.getSessionTaint?.() ?? session.taint,
      });
    }
    return { ok: true, value: { response: responseText, tokenUsage: tokens } };
  }

  // Persist assistant response and create lineage record
  const sessionKey = session.id as string;
  const sessionTaint = state.config.getSessionTaint?.() ?? session.taint;

  if (state.config.messageStore) {
    const feedback = !image && responseText && responseText !== FALLBACK_RESPONSE && deduped === null
      ? completion.responseFeedback
      : undefined;
    const record = await state.config.messageStore.append({
      ...(image && { generatedImage: image }),
      ...(feedback && { responseFeedback: feedback }),
      session_id: sessionKey,
      role: "assistant",
      content: responseText,
      classification: sessionTaint,
      token_count: tokens.outputTokens,
      ...(reasoning ? { reasoning } : {}),
      ...(completion.provider ? { provider: completion.provider } : {}),
      ...(completion.model ? { model: completion.model } : {}),
    });
    if (image && !signal?.aborted) state.emit({type: "response", text: responseText, generatedImageId: record.message_id});
    if (!signal?.aborted && state.config.isOwnerSession?.()) state.emit({ type: "chat_message_saved", role: "assistant", messageId: record.message_id, ...(feedback && { feedbackId: feedback.id }) });
  }

  if (state.config.lineageStore) {
    await state.config.lineageStore.create({
      content: responseText,
      origin: {
        source_type: "agent_response",
        source_name: "assistant",
        accessed_at: new Date().toISOString(),
        accessed_by: session.userId as string,
        access_method: "llm_generation",
      },
      classification: {
        level: sessionTaint,
        reason: "Assistant response",
      },
      sessionId: session.id,
    });
  }

  return {
    ok: true,
    value: {
      response: responseText,
      tokenUsage: state.config.recordStepUsage
        ? { ...tokens }
        : {
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
        },
    },
  };
}

/** @deprecated Use deliverFinalResponse instead */
export const handleFinalResponse = deliverFinalResponse;
