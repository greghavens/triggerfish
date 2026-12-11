/**
 * LLM provider streaming and call orchestration.
 *
 * Consumes provider streams with repetition detection,
 * runs LLM provider calls with provider selection, and
 * accumulates token usage across iterations.
 *
 * @module
 */

import { reviewEnabled } from "../../plugin/reply_review.ts";
import type {
  LlmCompletionResult,
  LlmStreamChunk,
  LlmUsage,
} from "../../core/types/llm.ts";
import { addModelUsage } from "../orchestrator/orchestrator.ts";
import { selectChatToolSchemas } from "../dispatch/tool_search.ts";
import { convertToolsToNativeFormat } from "../dispatch/tool_format.ts";
import { detectRepetition } from "../dispatch/response_quality.ts";
import { isTransientModelAvailabilityError } from "../providers/retry.ts";
import { createLogger } from "../../core/logger/mod.ts";
import { createThinkingFilter } from "../../core/streaming/think_filter.ts";
import { evaluatePreOutputHook } from "../dispatch/response_handling.ts";
import { canFlowTo } from "../../core/types/classification.ts";
import { countTokens } from "../compactor/compactor_tokens.ts";
import {
  compactHistoryAfterOverflow,
  compactProtectedHistoryAfterOverflow,
} from "../compactor/history_compaction.ts";
import {
  isContextOverflowError,
  isProtectedContextOverflow,
  ProtectedContextOverflow,
} from "./context_overflow.ts";
import {
  MAX_MODEL_CALL_EVIDENCE,
  type ModelCallUsage,
} from "../../core/types/orchestrator.ts";

const log = createLogger("llm-streaming");
import type { OrchestratorEventCallback } from "../orchestrator/orchestrator_types.ts";
import { MAX_TOOL_ITERATIONS } from "../orchestrator/orchestrator_types.ts";
import type { AgentLoopContext, LlmCallOutcome } from "./loop_types.ts";
import {
  buildLlmMessages,
  historyForRevision,
  CANCELLED_RESULT,
  logFirstIterationDetails,
  resolveActiveToolList,
  traceLog,
} from "./loop_types.ts";

/**
 * Characters of new content between repetition detection checks.
 * Balances early detection (~500 chars of looping) vs. CPU cost.
 */
const STREAMING_REPETITION_CHECK_INTERVAL = 500;

/** Options for consuming a provider stream. */
interface ConsumeStreamOptions {
  /** Abort signal — checked each chunk to honour ESC/Ctrl+C during streaming. */
  readonly signal?: AbortSignal;
  readonly onText?: (text: string) => Promise<void>;
  readonly onToolCall?: (call: unknown) => void;
}

/** Release the turn even if a provider stalls while handling its abort signal. */
export async function awaitModelCall<T>(
  call: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return await call();
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([promise, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return call();
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Consume a provider stream, emitting response_chunk events, and return a completion result. */
export async function consumeProviderStream(
  stream: AsyncIterable<LlmStreamChunk>,
  emit: OrchestratorEventCallback,
  options?: ConsumeStreamOptions,
): Promise<LlmCompletionResult> {
  let content = "";
  let reasoning = "";
  let toolCalls: readonly unknown[] = [];
  let toolInputObserved = false;
  let reasoningBlocks: readonly unknown[] | undefined;
  let usage = { inputTokens: 0, outputTokens: 0 };
  let finishReason: string | undefined;
  let feedback: LlmCompletionResult["responseFeedback"];
  let lastRepetitionCheckLen = 0;
  const signal = options?.signal;

  for await (const chunk of stream) {
    if (signal?.aborted) {
      finishReason = "cancelled";
      emit({ type: "response_chunk", text: "", done: true });
      break;
    }

    if (chunk.reasoning) {
      reasoning += chunk.reasoning;
      emit({ type: "reasoning_chunk", text: chunk.reasoning, done: false });
    }
    content += chunk.text;
    if (chunk.text) {
      emit({ type: "response_chunk", text: chunk.text, done: false });
    }

    // Detect repetition loops during streaming to abort early.
    const sinceLastCheck = content.length - lastRepetitionCheckLen;
    if (sinceLastCheck >= STREAMING_REPETITION_CHECK_INTERVAL) {
      lastRepetitionCheckLen = content.length;
      const deduped = detectRepetition(content);
      if (deduped !== null) {
        content = deduped;
        finishReason = "repetition";
        emit({ type: "response_chunk", text: "", done: true });
        break;
      }
    }

    if (chunk.text && options?.onText) await options.onText(chunk.text);
    if (chunk.toolInputObserved || chunk.completedToolCall !== undefined || chunk.toolCalls?.length) {
      toolInputObserved = true;
    }
    if (chunk.completedToolCall !== undefined && !signal?.aborted) {
      options?.onToolCall?.(chunk.completedToolCall);
    }

    if (chunk.done) {
      if (chunk.responseFeedback) feedback = chunk.responseFeedback;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.toolCalls) toolCalls = chunk.toolCalls;
      if (chunk.reasoningBlocks) reasoningBlocks = chunk.reasoningBlocks;
      if (chunk.finishReason) finishReason = chunk.finishReason;
      emit({ type: "response_chunk", text: "", done: true });
    }
  }
  return {
    content,
    toolCalls,
    ...(toolInputObserved && !toolCalls.length && { toolInputObserved: true as const }),
    usage,
    ...(finishReason ? { finishReason } : {}),
    ...(feedback ? { responseFeedback: feedback } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningBlocks ? { reasoningBlocks } : {}),
  };
}

/** Preview answer text only when the destination policy is independent of the complete reply. */
function authorizeReplyChunks(ctx: AgentLoopContext) {
  const { onReplyChunk, signal, session, targetClassification } = ctx;
  const { config, sourceBoundTurn } = ctx.state;
  if (
    !onReplyChunk || reviewEnabled(ctx) || ctx.toolPersistence || ctx.workerBoundary ||
    sourceBoundTurn?.active || !config.hookRunner.canStreamOutput?.()
  ) return undefined;

  const filter = createThinkingFilter(false);
  return async (text: string) => {
    if (signal?.aborted || !config.hookRunner.canStreamOutput?.()) return;
    const visible = filter.filter(text).visible;
    if (!visible) return;
    const taint = config.getSessionTaint?.() ?? session.taint;
    if (!canFlowTo(taint, targetClassification)) return;
    const decision = await evaluatePreOutputHook(
      config,
      session,
      visible,
      targetClassification,
      true,
    );
    if (
      decision.ok && !signal?.aborted &&
      taint === (config.getSessionTaint?.() ?? session.taint) &&
      config.hookRunner.canStreamOutput?.()
    ) onReplyChunk(visible);
  };
}

/** Shape of the route sent with one provider call, measured without retaining its text. */
interface CallShape {
  readonly provider?: string;
  readonly model?: string;
  readonly contextWindow?: number;
  readonly systemTokensEstimate?: number;
  readonly toolSchemaTokensEstimate?: number;
  readonly toolsOffered: number;
}

// Plain route identifiers only: no "@" or "//", so URLs and userinfo cannot pass.
const routeName = /^(?!.*\/\/)[\w.:/+-]{1,128}$/;
const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Iterations of one turn usually resend the same prompt and schemas. The memo
// is keyed by the turn's accumulator, so no text outlives the turn.
const lastCounts = new WeakMap<
  object,
  Map<"system" | "tools", { text: string; tokens: number }>
>();
function memoCount(
  turn: object,
  kind: "system" | "tools",
  text: string,
): number | undefined {
  let counts = lastCounts.get(turn);
  if (!counts) lastCounts.set(turn, counts = new Map());
  const last = counts.get(kind);
  if (last?.text === text) return last.tokens;
  try {
    const tokens = countTokens(text);
    counts.set(kind, { text, tokens });
    return tokens;
  } catch {
    return undefined;
  }
}

/**
 * Build per-call evidence from the provider-reported usage. Only counts and
 * route names are kept, never prompt, tool argument, or result text.
 */
export function modelCallEvidence(
  completion: {
    readonly usage: LlmUsage;
    readonly provider?: string;
    readonly model?: string;
    readonly toolCalls?: readonly unknown[];
  },
  shape: CallShape,
  at = new Date(),
): ModelCallUsage {
  const { usage } = completion;
  const provider = completion.provider ?? shape.provider;
  const model = completion.model ?? shape.model;
  const billed = typeof usage.reportedCostUsd === "number" &&
    Number.isFinite(usage.reportedCostUsd) && usage.reportedCostUsd >= 0;
  return {
    at: at.toISOString(),
    provider: provider !== undefined && routeName.test(provider)
      ? provider
      : "unknown",
    ...(model !== undefined && routeName.test(model) && { model }),
    inputTokens: tokenCount(usage.inputTokens) ? usage.inputTokens : 0,
    outputTokens: tokenCount(usage.outputTokens) ? usage.outputTokens : 0,
    ...(tokenCount(usage.cachedInputTokens) &&
      { cachedInputTokens: usage.cachedInputTokens }),
    ...(tokenCount(usage.cacheWriteInputTokens) &&
      { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
    ...(tokenCount(usage.reasoningTokens) &&
      { reasoningTokens: usage.reasoningTokens }),
    ...(billed ? { reportedCostUsd: usage.reportedCostUsd } :
      typeof usage.estimatedCostUsd === "number" && Number.isFinite(usage.estimatedCostUsd) &&
      usage.estimatedCostUsd >= 0 && typeof usage.costEstimateAsOf === "string" &&
      Number.isFinite(Date.parse(usage.costEstimateAsOf)) && {
        estimatedCostUsd: usage.estimatedCostUsd,
        costEstimateAsOf: usage.costEstimateAsOf,
      }),
    ...(tokenCount(shape.contextWindow) && shape.contextWindow > 0 &&
      { contextWindow: shape.contextWindow }),
    ...(tokenCount(shape.systemTokensEstimate) &&
      { systemTokensEstimate: shape.systemTokensEstimate }),
    ...(tokenCount(shape.toolSchemaTokensEstimate) &&
      { toolSchemaTokensEstimate: shape.toolSchemaTokensEstimate }),
    toolsOffered: shape.toolsOffered,
    toolCallsRequested: completion.toolCalls?.length ?? 0,
  };
}

/** Append one call to the turn's shared accumulator without mutating resumed state. */
function recordCallEvidence(ctx: AgentLoopContext, call: ModelCallUsage): void {
  const tokens = ctx.tokens as typeof ctx.tokens & {
    calls?: readonly ModelCallUsage[];
  };
  tokens.calls = [...(tokens.calls ?? []), call].slice(-MAX_MODEL_CALL_EVIDENCE);
}

/** Accumulate token usage and log iteration stats. */
function accumulateTokenUsage(
  ctx: AgentLoopContext,
  completion: {
    usage: LlmUsage;
    provider?: string;
    model?: string;
    toolCalls?: readonly unknown[];
  },
  iterations: number,
  shape?: CallShape,
): void {
  addModelUsage(ctx.tokens, completion.usage);
  if (shape) {
    try {
      recordCallEvidence(ctx, modelCallEvidence(completion, shape));
    } catch {
      // Usage evidence never changes the turn outcome.
    }
  }
  ctx.state.orchLog.debug(
    `iter${iterations} tokens — input: ${completion.usage.inputTokens}, output: ${completion.usage.outputTokens}, cumulative: ${ctx.tokens.inputTokens}+${ctx.tokens.outputTokens}`,
  );
}

/** Records whether a provider attempt delivered anything to the turn. */
interface AttemptProgress {
  output: boolean;
}

/** Mark the attempt as having produced output once the first chunk arrives. */
async function* trackStreamOutput(
  stream: AsyncIterable<LlmStreamChunk>,
  progress: AttemptProgress,
): AsyncIterable<LlmStreamChunk> {
  for await (const chunk of stream) {
    progress.output = true;
    yield chunk;
  }
}

/** Run a single LLM provider call and return the raw completion. */
async function runLlmProviderCall(
  ctx: AgentLoopContext,
  iterations: number,
  onFirstToolCall?: (call: unknown, tools: readonly import("../../core/types/tool.ts").ToolDefinition[]) => void,
  progress: AttemptProgress = { output: false },
  textOnly = false,
) {
  const registry = ctx.state.config.providerRegistry;
  const taint = ctx.state.config.getSessionTaint?.() ??
    (registry.requireExactClassification ? ctx.session.taint : "PUBLIC");
  const classificationProvider = registry.getForClassification(taint);
  const provider = classificationProvider ??
    (registry.requireExactClassification ? undefined : registry.getDefault());
  if (!provider) throw new Error("The approved model route is unavailable.");
  ctx.state.orchLog.debug("Provider selected for LLM call", {
    operation: "runLlmProviderCall",
    iteration: iterations,
    taint,
    provider: provider.name,
    usedClassificationOverride: classificationProvider !== undefined,
  });
  traceLog(
    ctx.state,
    `iter${iterations} provider`,
    `taint=${taint} provider=${provider.name}`,
  );
  const tools = !textOnly && ctx.state.toolExecutor
    ? structuredClone(resolveActiveToolList(ctx.state))
    : [];
  const interactiveOwner = ctx.state.config.isOwnerSession?.() === true &&
    !ctx.toolPersistence && !ctx.workerBoundary;
  const presentation = ctx.state.config.toolPresentation;
  const presented = presentation?.present(tools) ?? tools;
  const offer = interactiveOwner
    ? selectChatToolSchemas(presented, ctx.discovery.selected)
    : presented;
  ctx.discovery.offered = offer === presented
    ? undefined
    : new Set(offer.map((tool) => tool.name));
  ctx.discovery.presented = presentation
    ? new Set(offer.map((tool) => tool.name))
    : undefined;
  const route = {
    provider: provider.name,
    ...(provider.model ? { model: provider.model } : {}),
    ...(provider.contextWindow ? { contextWindow: provider.contextWindow } : {}),
  };
  if (!textOnly && iterations === 1 && interactiveOwner && !ctx.state.sourceBoundTurn?.active &&
    provider.selectOperatorStatusTool) {
    const completion = await provider.selectOperatorStatusTool(offer, ctx.signal, usage => addModelUsage(ctx.tokens, usage));
    ctx.signal?.throwIfAborted();
    if (completion) {
      return { completion, tools, shape: ctx.state.config.recordStepUsage ? { ...route, toolsOffered: offer.length } : undefined };
    }
  }
  const instructions = ctx.state.config.getOfferedToolPrompt?.(
    ctx.discovery.offered ?? new Set(offer.map((tool) => tool.name)),
  );
  const systemPrompt = instructions ? ctx.systemPrompt + "\n\n" + instructions : ctx.systemPrompt;
  const messages = buildLlmMessages(systemPrompt, historyForRevision(ctx), provider, ctx.activeUser, await ctx.state.config.readChatResults?.(), !!ctx.state.config.readChatResults);
  traceLog(
    ctx.state,
    `iter${iterations} sending`,
    `${messages.length} msgs, sysPrompt=${systemPrompt.length}chars, history=${ctx.history.length} entries`,
  );
  if (
    iterations === 1 && !ctx.toolPersistence &&
    !ctx.state.sourceBoundTurn?.active
  ) {
    logFirstIterationDetails(ctx.state, systemPrompt, ctx.history);
  }
  const nativeTools = convertToolsToNativeFormat(offer);
  if (ctx.discovery.offered) {
    const deferred = presented.filter((tool) =>
      !ctx.discovery.offered!.has(tool.name)
    );
    const search = nativeTools.find((tool) =>
      tool.function.name === "search_tools"
    )!;
    search.function.description +=
      " Use select: with one or more names to load their functions for the next call. Available names: " +
      deferred.map((tool) => tool.name).filter((name) =>
        /^[a-zA-Z0-9_.:-]{1,128}$/.test(name)
      ).join(", ");
  }
  // Sizes are measured here and only the counts are kept.
  const shape: CallShape | undefined = ctx.state.config.recordStepUsage ? {
    ...route,
    systemTokensEstimate: memoCount(ctx.tokens, "system", systemPrompt),
    toolSchemaTokensEstimate: nativeTools.length
      ? memoCount(ctx.tokens, "tools", JSON.stringify(nativeTools))
      : 0,
    toolsOffered: nativeTools.length,
  } : undefined;
  const callOptions = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    sessionId: ctx.sessionKey,
    modelUsageClassification: taint,
  };

  const streamingPreference = ctx.state.config.getEnableStreaming
    ? ctx.state.config.getEnableStreaming()
    : ctx.state.config.enableStreaming;
  const useStreaming = streamingPreference !== false &&
    provider.stream !== undefined;
  const attribution = {
    provider: provider.name,
    ...(provider.model ? { model: provider.model } : {}),
  };
  ctx.signal?.throwIfAborted();
  try {
    if (useStreaming) {
      let first = true;
      const stream = trackStreamOutput(
        provider.stream!(messages, nativeTools, callOptions),
        progress,
      );
      const completion = await consumeProviderStream(
        stream,
        // Keep final-response publication on its existing enforcement path.
        () => {},
        {
          signal: ctx.signal,
          onText: textOnly ? undefined : authorizeReplyChunks(ctx),
          onToolCall: onFirstToolCall && ((call) => {
            if (!first) return;
            first = false;
            onFirstToolCall(call, tools);
          }),
        },
      );
      return {
        completion: {
          ...completion,
          ...attribution,
          publishBufferedChunks: !(ctx.toolPersistence || ctx.workerBoundary ||
            ctx.state.sourceBoundTurn?.active),
        },
        tools,
        shape,
      };
    }

    const completion = await provider.complete(
      messages,
      nativeTools,
      callOptions,
    );
    return { completion: { ...completion, ...attribution }, tools, shape };
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    log.error("LLM provider call failed", {
      operation: "runLlmProviderCall",
      provider: provider.name,
      iteration: iterations,
      streaming: useStreaming,
      ...(!ctx.toolPersistence && !ctx.workerBoundary &&
        !ctx.state.sourceBoundTurn?.active && { err }),
    });
    if (
      ctx.toolPersistence || ctx.workerBoundary ||
      ctx.state.sourceBoundTurn?.active
    ) {
      // Only the classification leaves this block: never the provider error.
      if (
        protectedOverflowEligible(ctx, progress) && isContextOverflowError(err)
      ) throw new ProtectedContextOverflow();
      if (!ctx.signal?.aborted) {
        ctx.state.config.onProtectedModelFailure?.(
          isTransientModelAvailabilityError(err),
        );
      }
      throw new Error("The protected model call failed");
    }
    throw err;
  }
}

/** Graceful end of a turn whose context cannot be made to fit the model. */
const CONTEXT_OVERFLOW_STOP: LlmCallOutcome = {
  ok: false,
  result: {
    ok: false,
    error:
      "The conversation is too long for the model's context window and could not be compacted further.",
  },
};

/**
 * Overflow recovery applies only to an explicit context-overflow rejection
 * of an unprotected call that delivered nothing: no streamed text, reasoning
 * or tool call. Protected calls never reach here with a recognizable error.
 */
function mayRecoverFromOverflow(
  ctx: AgentLoopContext,
  error: unknown,
  progress: AttemptProgress,
): boolean {
  return !progress.output && !ctx.signal?.aborted &&
    !ctx.toolPersistence && !ctx.workerBoundary &&
    !ctx.state.sourceBoundTurn?.active &&
    isContextOverflowError(error);
}

/**
 * A protected call may recover from overflow only in a Code worker turn: a
 * worker boundary, the Code reauthorization hook, no tool persistence and no
 * source-bound turn, and nothing delivered by the attempt. Every other
 * protected workflow keeps its generic failure and its existing handling.
 */
function protectedOverflowEligible(
  ctx: AgentLoopContext,
  progress: AttemptProgress,
): boolean {
  return !progress.output && !ctx.signal?.aborted &&
    !!ctx.workerBoundary && !!ctx.recheckWorkerBoundary &&
    !!ctx.state.config.reauthorizeContextOverflow &&
    !ctx.toolPersistence && !ctx.state.sourceBoundTurn?.active;
}

const WORKER_STOPPED: LlmCallOutcome = {
  ok: false,
  result: { ok: false, error: "The worker was stopped" },
};

/** End a protected overflow that cannot be recovered, as a model failure. */
function protectedOverflowStop(ctx: AgentLoopContext): LlmCallOutcome {
  if (!ctx.signal?.aborted) ctx.state.config.onProtectedModelFailure?.(false);
  return CONTEXT_OVERFLOW_STOP;
}

/**
 * Compact a Code worker history after a protected overflow and reauthorize
 * the rebuilt call. Returns undefined when the retry may proceed, otherwise
 * the outcome that ends the step. Authority is checked before history is
 * replaced (compaction) and again before the next call (generation), the
 * latter through the worker's own before_model boundary, so pending guidance
 * is delivered and a stop is honored. A denial at either point restores the
 * history the step started with. No provider text is logged.
 */
async function prepareProtectedOverflowRetry(
  ctx: AgentLoopContext,
  iterations: number,
): Promise<LlmCallOutcome | undefined> {
  const reauthorize = ctx.state.config.reauthorizeContextOverflow;
  const recheck = ctx.recheckWorkerBoundary;
  if (!reauthorize || !recheck || !ctx.workerBoundary || ctx.toolPersistence ||
    ctx.state.sourceBoundTurn?.active) {
    throw new Error("The protected model call failed");
  }
  if (ctx.signal?.aborted) return CANCELLED_RESULT;
  ctx.state.orchLog.warn(
    `iter${iterations} protected call reported context overflow — compacting history`,
    { operation: "callLlmAndRecordUsage", iteration: iterations },
  );
  const authorize = async () => {
    if (ctx.signal?.aborted) return false;
    try {
      return await reauthorize(ctx.signal) === true && !ctx.signal?.aborted;
    } catch {
      return false;
    }
  };
  const before = [...ctx.history];
  const revision = ctx.nudge.revision;
  const revisionAt = revision?.at;
  let status: Awaited<ReturnType<typeof compactProtectedHistoryAfterOverflow>>;
  try {
    status = await compactProtectedHistoryAfterOverflow(
      ctx.history,
      ctx.state.compactor,
      authorize,
      ctx.signal,
    );
  } catch {
    return ctx.signal?.aborted ? CANCELLED_RESULT : protectedOverflowStop(ctx);
  }
  if (ctx.signal?.aborted) {
    // History is replaced only after an authorized, unaborted check.
    return CANCELLED_RESULT;
  }
  if (status === "denied") return WORKER_STOPPED;
  if (status === "unshrinkable") return protectedOverflowStop(ctx);
  if (revision) revision.at = Math.min(revision.at, ctx.history.length);
  const after = [...ctx.history];
  const restore = () => {
    // Put back the original history unless something else changed it since.
    if (
      after.length === ctx.history.length &&
      after.every((entry, index) => ctx.history[index] === entry)
    ) {
      ctx.history.splice(0, ctx.history.length, ...before);
      if (revision && revisionAt !== undefined) revision.at = revisionAt;
    }
  };
  if (!await authorize()) {
    restore();
    return ctx.signal?.aborted ? CANCELLED_RESULT : WORKER_STOPPED;
  }
  let decision: "proceed" | "steered" | "stopped";
  try {
    decision = await recheck();
  } catch {
    decision = "stopped";
  }
  if (decision === "stopped" || ctx.signal?.aborted) {
    restore();
    return ctx.signal?.aborted ? CANCELLED_RESULT : WORKER_STOPPED;
  }
  return undefined;
}

/** Compact the turn's history with the shared compactor after an overflow. */
async function compactAfterOverflow(
  ctx: AgentLoopContext,
  iterations: number,
): Promise<"compacted" | "unshrinkable" | "cancelled"> {
  ctx.state.orchLog.warn(
    `iter${iterations} provider reported context overflow — compacting history`,
    { operation: "callLlmAndRecordUsage", iteration: iterations },
  );
  let compacted: boolean;
  try {
    compacted = await compactHistoryAfterOverflow(
      ctx.history,
      ctx.state.compactor,
      ctx.state.config,
      ctx.session,
      ctx.signal,
    );
  } catch (error) {
    if (ctx.signal?.aborted) return "cancelled";
    log.warn("Context overflow compaction failed", {
      operation: "compactAfterOverflow",
      iteration: iterations,
      err: error,
    });
    return "unshrinkable";
  }
  if (ctx.signal?.aborted) return "cancelled";
  if (!compacted) return "unshrinkable";
  // A pending review revision belongs at the end of the compacted history.
  const revision = ctx.nudge.revision;
  if (revision) revision.at = Math.min(revision.at, ctx.history.length);
  return "compacted";
}

/** Emit event, call LLM, accumulate tokens, and check abort. */
export async function callLlmAndRecordUsage(
  ctx: AgentLoopContext,
  iterations: number,
  onFirstToolCall?: Parameters<typeof runLlmProviderCall>[2],
  textOnly = false,
): Promise<LlmCallOutcome> {
  const maxIter = ctx.state.config.getMaxIterations?.() ??
    ctx.state.config.maxIterations ?? MAX_TOOL_ITERATIONS;
  ctx.state.emit({
    type: "llm_start",
    iteration: iterations,
    maxIterations: maxIter,
  });
  if (
    ctx.state.sourceBoundTurn?.active &&
    !await ctx.state.sourceBoundTurn.authorize()
  ) {
    return {
      ok: false,
      result: { ok: false, error: "The current tool source is unavailable." },
    };
  }
  const attempt = (progress: AttemptProgress) =>
    awaitModelCall(
      () => runLlmProviderCall(ctx, iterations, onFirstToolCall, progress, textOnly),
      ctx.signal,
    ).catch((error) => {
      if (ctx.signal?.aborted) return undefined;
      throw error;
    });
  const first: AttemptProgress = { output: false };
  let reply: Awaited<ReturnType<typeof attempt>>;
  try {
    reply = await attempt(first);
  } catch (error) {
    if (textOnly) {
      if (isProtectedContextOverflow(error) || mayRecoverFromOverflow(ctx, error, first)) {
        return CONTEXT_OVERFLOW_STOP;
      }
      throw error;
    }
    if (isProtectedContextOverflow(error)) {
      const stop = await prepareProtectedOverflowRetry(ctx, iterations);
      if (stop) return stop;
      try {
        reply = await attempt({ output: false });
      } catch (retryError) {
        // One overflow compaction per model call; a second rejection is final.
        if (!isProtectedContextOverflow(retryError)) throw retryError;
        ctx.state.orchLog.warn(
          `iter${iterations} protected context overflow persisted after compaction`,
          { operation: "callLlmAndRecordUsage", iteration: iterations },
        );
        return protectedOverflowStop(ctx);
      }
      if (!reply || ctx.signal?.aborted) return CANCELLED_RESULT;
      const { completion, tools, shape } = reply;
      accumulateTokenUsage(ctx, completion, iterations, shape);
      return { ok: true, completion, tools };
    }
    if (!mayRecoverFromOverflow(ctx, error, first)) throw error;
    const recovery = await compactAfterOverflow(ctx, iterations);
    if (recovery !== "compacted") {
      return recovery === "cancelled" ? CANCELLED_RESULT : CONTEXT_OVERFLOW_STOP;
    }
    const retry: AttemptProgress = { output: false };
    try {
      reply = await attempt(retry);
    } catch (retryError) {
      // One overflow compaction per model call; a second rejection is final.
      if (!retry.output && isContextOverflowError(retryError)) {
        ctx.state.orchLog.warn(
          `iter${iterations} context overflow persisted after compaction`,
          { operation: "callLlmAndRecordUsage", iteration: iterations },
        );
        return CONTEXT_OVERFLOW_STOP;
      }
      throw retryError;
    }
  }
  if (!reply || ctx.signal?.aborted) return CANCELLED_RESULT;
  const { completion, tools, shape } = reply;
  accumulateTokenUsage(ctx, completion, iterations, shape);
  if (!ctx.toolPersistence) {
    traceLog(
      ctx.state,
      `iter${iterations} raw length`,
      completion.content.length,
    );
  }
  return { ok: true, completion, tools };
}
