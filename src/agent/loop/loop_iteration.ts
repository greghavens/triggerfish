/**
 * Agent loop iteration — tool parsing, recovery nudges, and dispatch.
 *
 * Handles the mechanics of one LLM round-trip after the provider call:
 * parsing tool calls from the response, handling no-tool-call recovery,
 * and dispatching to either tool execution or final-response handling.
 *
 * @module
 */

import { redactCredentialText } from "../../core/logger/redaction/secret_patterns.ts";
import { reviewEnabled, reviewReply } from "../../plugin/reply_review.ts";
import { isDeepStrictEqual } from "node:util";
import { SOURCE_READ_REQUIRED } from "../dispatch/source_bound_turn.ts";
import { canFlowTo, type Result } from "../../core/types/classification.ts";
import { createThinkingFilter } from "../../core/streaming/think_filter.ts";
import { parseNativeToolCalls } from "../dispatch/tool_format.ts";
import {
  BUMPERS_BLOCK_USER_RESPONSE,
  orchestrateToolCallBatch,
  prepareConfiguredToolCall,
  type ToolCallBatchResult,
} from "../dispatch/tool_dispatch.ts";
import {
  deliverFinalResponse,
  evaluatePreOutputHook,
} from "../dispatch/response_handling.ts";
import {
  buildRecoveryNudge,
  classifyResponseQuality,
  type ResponseQuality,
} from "../dispatch/response_quality.ts";
import type {
  ParsedToolCall,
  ProcessMessageResult,
  ToolDefinition,
} from "../orchestrator/orchestrator_types.ts";
import { MAX_TOOL_ITERATIONS } from "../orchestrator/orchestrator_types.ts";
import type { OrchestratorState } from "../orchestrator/orchestrator.ts";
import type { AgentLoopContext, IterationOutcome } from "./loop_types.ts";
import {
  injectSoftLimitWarning,
  MAX_EOS_RETRIES,
  recordToolCallsAndDetectLoop,
  traceLog,
} from "./loop_types.ts";

// Re-export from llm_streaming for backward compatibility
export {
  callLlmAndRecordUsage,
  consumeProviderStream,
} from "./llm_streaming.ts";

// ─── Per-iteration data ─────────────────────────────────────────────────────

/** Data produced by a single LLM call, passed to dispatch functions. */
interface IterationData {
  readonly completion: {
    content: string;
    toolCalls?: readonly unknown[];
    finishReason?: string;
    reasoning?: string;
    reasoningBlocks?: readonly unknown[];
    publishBufferedChunks?: boolean;
    provider?: string;
    model?: string;
    responseFeedback?: import("../../core/types/llm.ts").ResponseFeedbackRef;
  };
  readonly tools: readonly ToolDefinition[];
  readonly iteration: number;
  readonly streamedShell?: StreamedShellCall;
}

type StreamedShellCall = ParsedToolCall;

/** Retain the streamed identity so a changed final call cannot be executed. */
export function captureStreamedShellCall(
  ctx: AgentLoopContext,
  tools: readonly ToolDefinition[],
  raw: unknown,
): StreamedShellCall | undefined {
  const { state } = ctx;
  if (
    !ctx.onReplyChunk || !ctx.signal || ctx.signal.aborted ||
    !state.config.isOwnerSession?.() || !state.toolExecutor ||
    ctx.toolPersistence || ctx.workerBoundary || ctx.beforeToolBatch ||
    ctx.onToolBatchCheckpoint || state.sourceBoundTurn?.active
  ) return;
  const [original] = parseNativeToolCalls([raw], state.orchLog, true);
  if (
    original?.name !== "run_command" || !original.id ||
    original.argsParseError ||
    !tools.some((tool) => tool.name === original.name) ||
    ctx.discovery.offered?.has(original.name) === false
  ) return;
  return original;
}

// ─── Tool call parsing ──────────────────────────────────────────────────────

/** Parse tool calls from completion and determine tool availability. */
function parseCompletionToolCalls(
  completion: { toolCalls?: readonly unknown[] },
  tools: readonly ToolDefinition[],
  state: OrchestratorState,
  protectedOutput = false,
  mapCall?: (call: ParsedToolCall, index: number) => ParsedToolCall,
): { parsedCalls: readonly ParsedToolCall[]; hasTools: boolean } {
  const hasTools = !!(tools.length > 0 && state.toolExecutor) ||
    !!state.planManager;
  let parsedCalls: readonly ParsedToolCall[] = [];
  if (
    hasTools && Array.isArray(completion.toolCalls) &&
    completion.toolCalls.length > 0
  ) {
    parsedCalls = parseNativeToolCalls(
      completion.toolCalls,
      state.orchLog,
      protectedOutput,
      mapCall,
    );
  }
  return { parsedCalls, hasTools };
}

/** Rewrite a provider frame in place by position, retaining its native call id and shape. */
function withDispatchIdentity(raw: unknown, call: ParsedToolCall): unknown {
  if (!raw || typeof raw !== "object") return raw;
  if ("function" in raw && raw.function && typeof raw.function === "object") {
    return {
      ...raw,
      function: {
        ...raw.function,
        name: call.name,
        arguments: JSON.stringify(call.args),
      },
    };
  }
  if ("type" in raw && raw.type === "tool_use") {
    return { ...raw, name: call.name, input: call.args };
  }
  return raw;
}

// ─── No-tool-call recovery ──────────────────────────────────────────────────

/** Regex to strip `<think>...</think>` tags the LLM emits as raw text. */
const THINK_TAG_REGEX = /<think>[\s\S]*?<\/think>/g;

/**
 * Strip orphaned `</think>` tags that appear without a matching `<think>`.
 *
 * The SSE provider synthesizes `<think>`/`</think>` around reasoning_content
 * chunks. When the model returns reasoning followed by content, the opening
 * `<think>` may be consumed during streaming while the `</think>` leaks into
 * the accumulated content string. The paired regex above misses these orphans.
 */
const ORPHAN_THINK_CLOSE_REGEX = /<\/think>/g;

/**
 * Detect a premature end-of-stream: empty content, no tool calls, clean finish.
 *
 * Some providers (notably Fireworks/Kimi K2.5 over SSE) occasionally return an
 * empty completion for transient reasons — the stream closes cleanly with no
 * content and no tool calls, and `finish_reason` is not "length" (so it's not
 * truncation). A straight retry without modifying history usually succeeds.
 *
 * Injecting a recovery nudge here would contaminate the prompt and reinforce
 * the empty-response pattern. Retrying silently up to {@link MAX_EOS_RETRIES}
 * times preserves the original turn.
 */
function isPrematureEos(
  finalText: string,
  finishReason: string | undefined,
): boolean {
  if (finalText.length > 0) return false;
  if (finishReason === "length") return false;
  return true;
}

/** Retry on premature EOS without modifying history. Returns null when retries exhausted. */
function attemptPrematureEosRetry(
  ctx: AgentLoopContext,
  iteration: number,
): IterationOutcome | null {
  if (ctx.nudge.eosRetries >= MAX_EOS_RETRIES) return null;
  ctx.nudge.eosRetries++;
  ctx.state.orchLog.warn(
    `iter${iteration} premature_eos detected — retrying (${ctx.nudge.eosRetries}/${MAX_EOS_RETRIES})`,
    {
      operation: "attemptPrematureEosRetry",
      iteration,
      retry: ctx.nudge.eosRetries,
      maxRetries: MAX_EOS_RETRIES,
    },
  );
  return { action: "continue" };
}

/** Attempt recovery nudge for empty/junk, leaked-intent, or trailing-intent responses. */
function attemptRecoveryNudge(
  ctx: AgentLoopContext,
  _completion: { content: string },
  quality: ResponseQuality,
): IterationOutcome | null {
  if (ctx.nudge.count >= 5) return null;
  ctx.nudge.count++;
  // Do NOT push the failed completion content into history. When the model
  // outputs mimicked placeholders or leaked-intent narration, injecting that
  // text as an assistant message reinforces the pattern and contaminates
  // subsequent turns.
  ctx.history.push({
    role: "user",
    content: buildRecoveryNudge(quality, ctx.nudge.count),
    compactionEvidence: true,
  });
  return { action: "continue" };
}

/** Handle the case when no tool calls were returned. */
async function handleNoToolCallsIteration(
  ctx: AgentLoopContext,
  iter: IterationData & { hasTools: boolean },
): Promise<IterationOutcome> {
  const finalText = iter.completion.content
    .replace(THINK_TAG_REGEX, "")
    .replace(ORPHAN_THINK_CLOSE_REGEX, "")
    .trim();
  if (!ctx.toolPersistence) {
    traceLog(
      ctx.state,
      `iter${iter.iteration} finalText length`,
      finalText.length,
    );
  }
  if (iter.completion.finishReason) {
    traceLog(
      ctx.state,
      `iter${iter.iteration} finishReason`,
      iter.completion.finishReason,
    );
  }

  if (isPrematureEos(finalText, iter.completion.finishReason)) {
    const retry = attemptPrematureEosRetry(ctx, iter.iteration);
    if (retry) return retry;
  }

  const quality = classifyResponseQuality({
    finalText,
    hasTools: iter.hasTools,
    finishReason: iter.completion.finishReason,
    allowJsonResponse: ctx.state.config.allowJsonResponse,
  });
  if (quality.isTruncated) {
    ctx.state.orchLog.warn(
      `iter${iter.iteration} response truncated (finish_reason=length) — tool call lost`,
      { operation: "handleNoToolCallsIteration", iteration: iter.iteration },
    );
  }
  if (quality.isDenseNarration) {
    ctx.state.orchLog.warn(
      `iter${iter.iteration} dense narration detected — model narrated without calling tools`,
      { operation: "handleNoToolCallsIteration", iteration: iter.iteration },
    );
  }
  const needsRecovery = quality.isEmptyOrJunk || quality.isLeakedIntent ||
    quality.hasTrailingIntent || quality.isTruncated ||
    quality.isDenseNarration;
  const maxIter = ctx.state.config.getMaxIterations?.() ??
    ctx.state.config.maxIterations ?? MAX_TOOL_ITERATIONS;
  if (needsRecovery && iter.iteration < maxIter) {
    const nudgeResult = attemptRecoveryNudge(ctx, iter.completion, quality);
    if (nudgeResult) return nudgeResult;
    // Nudges exhausted. If tool calls were made this turn, the model has
    // gathered information but is stuck in tool-calling mode. Strip tools
    // and force a text-only summary instead of returning FALLBACK_RESPONSE.
    if (ctx.toolCallHistory.calls.size > 0) {
      return { action: "force_text_only" };
    }
  }

  const feedback = await reviewReply(ctx, finalText, iter.completion);
  if (feedback) {
    ctx.nudge.revision = { at: ctx.history.length, callId: crypto.randomUUID(), draft: finalText, feedback };
    return { action: "continue" };
  }
  const result = await deliverFinalResponse(
    finalText,
    ctx.toolPersistence
      ? { ...iter.completion, reasoning: undefined, reasoningBlocks: undefined }
      : iter.completion,
    iter.hasTools,
    ctx.nudge.count,
    ctx.state,
    ctx.session,
    ctx.history,
    ctx.targetClassification,
    ctx.tokens,
    ctx.toolPersistence === undefined && !ctx.state.sourceBoundTurn?.active,
    ctx.signal,
  );
  if (result) return { action: "return", result };
  return {
    action: "return",
    result: { ok: false, error: "No response generated" },
  };
}

// ─── Tool-call iteration ────────────────────────────────────────────────────

/** A tool batch that ended the turn, carrying the turn's final result. */
export interface EndedToolTurn {
  readonly final: Result<ProcessMessageResult, string>;
}

/** Log, at WARN, how a bumpers-blocked turn was recorded. */
function logBumpersBlockedTurn(
  ctx: AgentLoopContext,
  blockedTool: string,
  decision: { readonly persistResponse: boolean; readonly delivered: boolean },
): void {
  const hasMessageStore = !!ctx.state.config.messageStore;
  const fields = {
    operation: "endBumpersBlockedTurn",
    sessionId: ctx.sessionKey,
    blockedTool,
    ...decision,
    hasMessageStore,
  };
  if (decision.persistResponse && decision.delivered && hasMessageStore) {
    ctx.state.orchLog.warn("Bumpers-blocked turn persisted", fields);
  } else {
    ctx.state.orchLog.warn(
      "Bumpers-blocked turn ended without transcript persistence",
      fields,
    );
  }
}

/**
 * End a bumpers-blocked turn through the normal final-response path.
 *
 * The canned response is emitted, appended to history and persisted exactly
 * like a model's final answer. The model is not called again, so it never
 * reacts to the block within this turn.
 */
async function endBumpersBlockedTurn(
  ctx: AgentLoopContext,
  blockedTool: string,
): Promise<EndedToolTurn> {
  const persistResponse = ctx.toolPersistence === undefined &&
    !ctx.state.sourceBoundTurn?.active;
  const final = await deliverFinalResponse(
    BUMPERS_BLOCK_USER_RESPONSE,
    { content: BUMPERS_BLOCK_USER_RESPONSE },
    false,
    0,
    ctx.state,
    ctx.session,
    ctx.history,
    ctx.targetClassification,
    ctx.tokens,
    persistResponse,
    ctx.signal,
  ) ?? { ok: false, error: "No response generated" };
  logBumpersBlockedTurn(ctx, blockedTool, {
    persistResponse,
    delivered: final.ok,
  });
  return { final };
}

/**
 * Whether every parsed tool call carries a provider-supplied ID.
 *
 * When all IDs are present we can serialize results as proper
 * `role: "tool"` messages keyed by `tool_call_id`. When any are missing
 * (older provider, malformed response), we fall back to the legacy
 * `[TOOL_RESULT name="..."]` user-role bundling so we don't send a
 * malformed call/result pair to the API.
 */
function allCallsHaveIds(
  calls: readonly ParsedToolCall[],
): boolean {
  return calls.length > 0 && calls.every((c) => typeof c.id === "string");
}

/**
 * Persist the assistant turn that requested tools.
 *
 * Only the final assistant response reaches the message store otherwise, so
 * without this the reasoning behind every tool call — and the calls themselves —
 * are never recorded anywhere durable.
 */
async function persistAssistantToolCallTurn(
  ctx: AgentLoopContext,
  iter: IterationData & { parsedCalls: readonly ParsedToolCall[] },
  content: string,
): Promise<void> {
  const store = ctx.state.config.messageStore;
  if (!store || ctx.state.sourceBoundTurn?.active) return;
  if (ctx.toolPersistence) {
    const toolCalls = iter.parsedCalls.flatMap((call) => {
      if (call.argsParseError) return [];
      const args = ctx.toolPersistence!.projectCall({
        name: call.name,
        ...(call.id !== undefined && { id: call.id }),
        args: structuredClone(call.args),
      });
      return args
        ? [{
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(args) },
        }]
        : [];
    });
    if (toolCalls.length) {
      await store.append({
        session_id: ctx.sessionKey,
        role: "assistant",
        content: " ",
        classification: ctx.state.config.getSessionTaint?.() ??
          ctx.session.taint,
        tool_calls: toolCalls,
      });
    }
    return;
  }
  const { config } = ctx.state;
  const taint = config.getSessionTaint?.() ?? ctx.session.taint;
  const current = () =>
    !ctx.signal?.aborted &&
    (!!ctx.authorizeToolProgress || !!ctx.onReplyChunk && !ctx.workerBoundary && config.isOwnerSession?.() === true) &&
    (config.isToolSessionCurrent?.(ctx.session.id) ?? true) &&
    taint === (config.getSessionTaint?.() ?? ctx.session.taint);
  const authorized = async () =>
    current() && (!ctx.authorizeToolProgress || await ctx.authorizeToolProgress()) && current();
  const toolProgress = !reviewEnabled(ctx) && !!content.trim() &&
    canFlowTo(taint, ctx.targetClassification) && await authorized() &&
    (await evaluatePreOutputHook(
      config,
      ctx.session,
      content,
      ctx.targetClassification,
      true,
    )).ok && current();
  ctx.signal?.throwIfAborted();
  const nativeToolCalls = iter.completion.toolCalls;
  const record = await store.append({
    session_id: ctx.sessionKey,
    role: "assistant",
    content: toolProgress && ctx.authorizeToolProgress ? redactCredentialText(content) : content,
    classification: taint,
    ...(toolProgress && { toolProgress: true }),
    tool_calls: Array.isArray(nativeToolCalls) && nativeToolCalls.length > 0
      ? nativeToolCalls
      : iter.parsedCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      })),
    ...(iter.completion.reasoning
      ? { reasoning: iter.completion.reasoning }
      : {}),
    ...(iter.completion.provider ? { provider: iter.completion.provider } : {}),
    ...(iter.completion.model ? { model: iter.completion.model } : {}),
  });
  if (toolProgress && await authorized()) {
    ctx.state.emit({
      type: "tool_progress",
      entry: {
        role: "assistant",
        messageId: record.message_id,
        sequence: record.sequence,
        text: record.content,
        taint: record.classification,
        timestamp: Date.parse(record.timestamp),
        toolProgress: true,
      },
    });
  }
}

/**
 * Append tool call results to history. Returns an error on abort, and an
 * {@link EndedToolTurn} when a bumpers block ended the turn.
 */
async function handleToolCallsIteration(
  ctx: AgentLoopContext,
  iter: IterationData & { parsedCalls: readonly ParsedToolCall[] },
): Promise<Result<EndedToolTurn | undefined, string>> {
  const configuredArgs = new Map<string, Record<string, unknown>>();
  if (ctx.state.config.configureToolCall) {
    iter = {
      ...iter,
      parsedCalls: iter.parsedCalls.map((call) => {
        const prepared = call.presentationDenied ? call :
          prepareConfiguredToolCall(ctx.state.config, call);
        if (call.id && prepared.args !== call.args) {
          configuredArgs.set(call.id, prepared.args);
        }
        return prepared;
      }),
    };
    if (configuredArgs.size && iter.completion.toolCalls) {
      iter = {
        ...iter,
        completion: {
          ...iter.completion,
          toolCalls: iter.completion.toolCalls.map((raw) => {
            if (!raw || typeof raw !== "object") return raw;
            const call = raw as Record<string, unknown>;
            const args = typeof call.id === "string" &&
              configuredArgs.get(call.id);
            if (!args) return raw;
            if (call.type === "tool_use") return { ...call, input: args };
            if (!call.function || typeof call.function !== "object") return raw;
            return {
              ...call,
              function: { ...call.function, arguments: JSON.stringify(args) },
            };
          }),
        },
      };
    }
  }
  if (ctx.beforeToolBatch) {
    if (ctx.signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
    try {
      await ctx.beforeToolBatch(
        iter.iteration,
        iter.parsedCalls.map((call) => ({
          name: call.name,
          ...(call.id !== undefined && { id: call.id }),
          args: structuredClone(call.args),
          ...(call.argsParseError && { malformed: true as const }),
        })),
      );
    } catch {
      return {
        ok: false,
        error: "The agent tool batch could not be recorded before dispatch",
      };
    }
    if (ctx.signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
  }
  const cleanedContent = createThinkingFilter(false)
    .filter(iter.completion.content).visible.trim();
  // When the LLM emits tool calls with no text content, use a single space
  // as the assistant message. Any readable placeholder text (even "[results]")
  // gets mimicked by the LLM on subsequent turns, producing zero-tool-call
  // iterations. A space is invisible and non-mimicable.
  const assistantContent = cleanedContent.length > 0 ? cleanedContent : " ";

  // Preserve native tool_calls on the assistant message so the model sees
  // its own calls (with original IDs) when history replays. Without this,
  // OpenAI-compatible models like Kimi K2.5 lose the call/result pairing
  // and repeat calls or go off-rails.
  const nativeToolCalls = iter.completion.toolCalls;
  const useNativeFormat = allCallsHaveIds(iter.parsedCalls) &&
    Array.isArray(nativeToolCalls) && nativeToolCalls.length > 0;
  // Reasoning rides along on tool-call turns only. DeepSeek returns a 400 if
  // the reasoning behind a tool call is not replayed, and GLM-4.7 loses its
  // plan between actions without it. Final answers carry no reasoning —
  // harmony drops the analysis channel once the model reaches its answer.
  const reasoning = iter.completion.reasoning;
  const reasoningBlocks = iter.completion.reasoningBlocks;
  if (useNativeFormat) {
    ctx.history.push({
      role: "assistant",
      content: assistantContent,
      tool_calls: nativeToolCalls,
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningBlocks ? { reasoningBlocks } : {}),
    });
  } else {
    ctx.history.push({
      role: "assistant",
      content: assistantContent,
      ...(reasoning ? { reasoning } : {}),
      ...(reasoningBlocks ? { reasoningBlocks } : {}),
    });
  }
  const maxIter = ctx.state.config.getMaxIterations?.() ??
    ctx.state.config.maxIterations ?? MAX_TOOL_ITERATIONS;

  let batchResult: Result<ToolCallBatchResult, string>;
  try {
    await persistAssistantToolCallTurn(ctx, iter, assistantContent);
    batchResult = await orchestrateToolCallBatch(
      iter.parsedCalls, ctx.state, ctx.session, ctx.sessionKey,
      ctx.targetClassification, ctx.signal, ctx.toolPersistence,
      ctx.workerBoundary, ctx.onToolDispatchOutcome, iter.tools,
      ctx.discovery.presented && ctx.discovery.offered
        ? new Set(iter.parsedCalls.filter((call) => !call.presentationDenied).map(({ name }) => name))
        : ctx.discovery.offered,
    );
  } catch (error) {
    if (!ctx.toolPersistence) throw error;
    return { ok: false, error: "The protected tool batch failed." };
  }
  if (!batchResult.ok) return batchResult;
  const generation = ctx.state.imageGeneration;
  if (generation?.pending) {
    if (!batchResult.value.bumpersBlocked && batchResult.value.results.some(result =>
      result.toolName === "generate_image" && !result.blocked && result.content.includes("Image generated for inline delivery.")
    )) generation.accepted = generation.pending;
    delete generation.pending;
  }
  if (ctx.discovery.offered) {
    for (const result of batchResult.value.results) {
      if (result.toolName !== "search_tools" || result.blocked) continue;
      // Only the discovery handler returns this receipt. Errors and withheld output grant no schemas.
      try {
        const receipt = JSON.parse(result.content);
        if (Array.isArray(receipt.tools)) {
          for (const tool of receipt.tools) {
            if (typeof tool?.name === "string") {
              ctx.discovery.selected.add(tool.name);
            }
          }
        }
      } catch { /* The search returned a validation or policy message. */ }
    }
  }

  const sessionHistory = ctx.state.histories.get(ctx.sessionKey);
  const firstSourceBatch = ctx.state.sourceBoundTurn?.active &&
    sessionHistory === ctx.history;
  if (firstSourceBatch) {
    // Keep the preceding conversation and matching tool frames. Authorized bytes
    // and subsequent model-derived text live only in this turn's private copy.
    ctx.history = [...sessionHistory];
    const retained = batchResult.value.results.map((r) =>
      r.reauthorize ? SOURCE_READ_REQUIRED : r.content
    );
    if (useNativeFormat) {
      for (const [index, result] of batchResult.value.results.entries()) {
        sessionHistory.push({
          role: "tool",
          content: retained[index],
          tool_call_id: result.toolCallId,
        });
      }
    } else {
      sessionHistory.push({
        role: "user",
        compactionEvidence: true,
        content: batchResult.value.results.map((r, i) =>
          `[TOOL_RESULT name="${r.toolName}"]
${retained[i]}
[/TOOL_RESULT]`
        ).join("\n\n"),
      });
    }
  }
  if (useNativeFormat) {
    // Native OpenAI format: one `role: "tool"` message per call, keyed
    // by tool_call_id. This is what Kimi K2.5 and other OpenAI-trained
    // models expect.
    for (const r of batchResult.value.results) {
      ctx.history.push({
        role: "tool",
        content: r.content,
        ...(r.toolCallId ? { tool_call_id: r.toolCallId } : {}),
      });
    }
  } else {
    // Legacy fallback for providers/responses without tool call IDs:
    // bundle all results into a single user-role message with text framing.
    const parts = batchResult.value.results.map((r) =>
      `[TOOL_RESULT name="${r.toolName}"]\n${r.content}\n[/TOOL_RESULT]`
    );
    ctx.history.push({
      role: "user",
      content: parts.join("\n\n"),
      compactionEvidence: true,
    });
  }

  if (batchResult.value.bumpersBlocked) {
    // The batch's results are paired in history above. The model is not
    // called again: the turn ends with the canned response, persisted.
    return {
      ok: true,
      value: await endBumpersBlockedTurn(
        ctx,
        batchResult.value.bumpersBlockedTool ?? "unknown",
      ),
    };
  }

  if (!ctx.state.sourceBoundTurn?.active) {
    await ctx.refreshCommittedHistory?.(batchResult.value.results);
  }
  // The dispatch batch returns one result per parsed call, in the same order.
  // Only a model-visible receipt that advances pagination exempts the call.
  const callsWithoutPageProgress = iter.parsedCalls.filter((_, index) =>
    ctx.signal?.aborted || batchResult.value.results[index]?.acceptDelivery?.() !== true
  );
  if (recordToolCallsAndDetectLoop(ctx.toolCallHistory, callsWithoutPageProgress)) {
    ctx.history.push({
      role: "user",
      content:
        "[SYSTEM] You are calling the same tool with the same arguments repeatedly. " +
        "This is not making progress. Try a different approach or provide your best answer now.",
    });
  }

  injectSoftLimitWarning(ctx.history, iter.iteration, maxIter);
  if (
    ctx.onToolBatchCheckpoint &&
    (!ctx.state.sourceBoundTurn?.active || firstSourceBatch)
  ) {
    if (ctx.signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
    try {
      const { modelRouteIdentity } = ctx.state.config.providerRegistry;
      await ctx.onToolBatchCheckpoint({
        ...(modelRouteIdentity !== undefined && { modelRouteIdentity }),
        history: structuredClone(
          firstSourceBatch ? sessionHistory! : ctx.history,
        ),
        completedIterations: iter.iteration,
        tokenUsage: { ...ctx.tokens },
        nudgeCount: ctx.nudge.count,
        eosRetries: ctx.nudge.eosRetries,
        toolCallCounts: firstSourceBatch ? [] : [...ctx.toolCallHistory.calls],
      });
    } catch {
      return {
        ok: false,
        error: "The agent tool batch checkpoint could not be saved",
      };
    }
    if (ctx.signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
  }
  return { ok: true, value: undefined };
}

// ─── Iteration dispatch ──────────────────────────────────────────────────────

/** Emit completion event and trace parsed tool call count. */
function emitToolCallParseResult(
  ctx: AgentLoopContext,
  parsedCalls: readonly ParsedToolCall[],
  iterations: number,
): void {
  traceLog(ctx.state, `iter${iterations} parsedCalls`, parsedCalls.length);
  ctx.state.emit({
    type: "llm_complete",
    iteration: iterations,
    hasToolCalls: parsedCalls.length > 0,
  });
}

/** Run a decided action through the normal tool policy, persistence and history pipeline. */
export function dispatchDecisionTool(ctx: AgentLoopContext, tools: readonly ToolDefinition[], iteration: number, call: ParsedToolCall & {id:string}) {
  return handleToolCallsIteration(ctx, {iteration,tools,parsedCalls:[call],completion:{
    content:"",toolCalls:[{id:call.id,type:"function",function:{name:call.name,arguments:JSON.stringify(call.args)}}],
  }});
}

/** Parse tool calls from LLM output and dispatch to appropriate handler. */
export async function dispatchIterationOutcome(
  ctx: AgentLoopContext,
  iter: IterationData,
): Promise<IterationOutcome> {
  const presentation = ctx.state.config.toolPresentation;
  const offered = ctx.discovery.presented;
  const nativeCalls = presentation && offered && iter.completion.toolCalls
    ? [...iter.completion.toolCalls]
    : undefined;
  const authorized = nativeCalls ? new Set(iter.tools.map(({ name }) => name)) : undefined;
  const protectedOutput = ctx.toolPersistence !== undefined ||
    ctx.state.sourceBoundTurn?.active === true;
  const { parsedCalls, hasTools } = parseCompletionToolCalls(
    iter.completion,
    iter.tools,
    ctx.state,
    protectedOutput,
    nativeCalls && presentation && offered && authorized
      ? (call, index) => {
        const visible = offered.has(call.name);
        const mapped = visible && !call.argsParseError && call.args &&
            typeof call.args === "object" && !Array.isArray(call.args)
          ? presentation.resolve(call.name, call.args)
          : undefined;
        const effective: ParsedToolCall = !visible || mapped === null ||
            (!call.argsParseError && !authorized.has(mapped?.name ?? call.name))
          ? { name: call.name, id: call.id, args: {}, presentationDenied: true }
          : call.argsParseError && protectedOutput
          ? { name: call.name, id: call.id, args: {}, argsParseError: "Expected a JSON object" }
          : mapped ? { ...call, ...mapped } : call;
        if (effective !== call) {
          nativeCalls[index] = withDispatchIdentity(nativeCalls[index], effective);
        }
        return effective;
      }
      : undefined,
  );
  if (nativeCalls) {
    const ids = parsedCalls.flatMap(({ id }) => id === undefined ? [] : [id]);
    if (new Set(ids).size !== ids.length) {
      return {
        action: "return",
        result: { ok: false, error: "The provider returned duplicate tool call IDs." },
      };
    }
    iter = { ...iter, completion: { ...iter.completion, toolCalls: nativeCalls } };
  }
  if (iter.streamedShell) {
    const first = parsedCalls[0];
    const original = iter.streamedShell;
    if (
      !first || first.id !== original.id || first.name !== original.name ||
      first.argsParseError || !isDeepStrictEqual(first.args, original.args) ||
      parsedCalls.slice(1).some((call) => call.id === first.id)
    ) {
      return {
        action: "return",
        result: { ok: false, error: "The provider changed a streamed tool call." },
      };
    }
  }
  emitToolCallParseResult(ctx, parsedCalls, iter.iteration);

  if (parsedCalls.length === 0) {
    return await handleNoToolCallsIteration(ctx, { ...iter, hasTools });
  }

  const toolResult = await handleToolCallsIteration(ctx, {
    ...iter,
    parsedCalls,
  });
  if (!toolResult.ok) return { action: "return", result: toolResult };
  if (toolResult.value) {
    return { action: "return", result: toolResult.value.final };
  }
  if (ctx.state.imageGeneration?.accepted && parsedCalls.length === 1 && parsedCalls[0].name === "generate_image") {
    const result = await deliverFinalResponse("", { content: "Generated an inline image." }, false, 0,
      ctx.state, ctx.session, ctx.history, ctx.targetClassification, ctx.tokens,
      !ctx.toolPersistence && !ctx.state.sourceBoundTurn?.active, ctx.signal);
    if (result) return {action: "return", result};
  }
  return { action: "continue" };
}
