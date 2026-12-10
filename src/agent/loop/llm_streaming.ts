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

/** Accumulate token usage and log iteration stats. */
function accumulateTokenUsage(
  ctx: AgentLoopContext,
  completion: { usage: LlmUsage },
  iterations: number,
): void {
  addModelUsage(ctx.tokens, completion.usage);
  ctx.state.orchLog.debug(
    `iter${iterations} tokens — input: ${completion.usage.inputTokens}, output: ${completion.usage.outputTokens}, cumulative: ${ctx.tokens.inputTokens}+${ctx.tokens.outputTokens}`,
  );
}

/** Run a single LLM provider call and return the raw completion. */
async function runLlmProviderCall(
  ctx: AgentLoopContext,
  iterations: number,
  onFirstToolCall?: (call: unknown, tools: readonly import("../../core/types/tool.ts").ToolDefinition[]) => void,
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
  const tools = ctx.state.toolExecutor
    ? structuredClone(resolveActiveToolList(ctx.state))
    : [];
  const interactiveOwner = ctx.state.config.isOwnerSession?.() === true &&
    !ctx.toolPersistence && !ctx.workerBoundary;
  const offer = interactiveOwner
    ? selectChatToolSchemas(tools, ctx.discovery.selected)
    : tools;
  ctx.discovery.offered = offer === tools
    ? undefined
    : new Set(offer.map((tool) => tool.name));
  if (iterations === 1 && interactiveOwner && !ctx.state.sourceBoundTurn?.active &&
    provider.selectOperatorStatusTool) {
    const completion = await provider.selectOperatorStatusTool(offer, ctx.signal, usage => addModelUsage(ctx.tokens, usage));
    ctx.signal?.throwIfAborted();
    if (completion) return { completion, tools };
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
    const deferred = tools.filter((tool) =>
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
      const stream = provider.stream!(messages, nativeTools, callOptions);
      const completion = await consumeProviderStream(
        stream,
        // Keep final-response publication on its existing enforcement path.
        () => {},
        {
          signal: ctx.signal,
          onText: authorizeReplyChunks(ctx),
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
      };
    }

    const completion = await provider.complete(
      messages,
      nativeTools,
      callOptions,
    );
    return { completion: { ...completion, ...attribution }, tools };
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

/** Emit event, call LLM, accumulate tokens, and check abort. */
export async function callLlmAndRecordUsage(
  ctx: AgentLoopContext,
  iterations: number,
  onFirstToolCall?: Parameters<typeof runLlmProviderCall>[2],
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
  const reply = await awaitModelCall(
    () => runLlmProviderCall(ctx, iterations, onFirstToolCall),
    ctx.signal,
  ).catch((error) => {
    if (ctx.signal?.aborted) return undefined;
    throw error;
  });
  if (!reply || ctx.signal?.aborted) return CANCELLED_RESULT;
  const { completion, tools } = reply;
  accumulateTokenUsage(ctx, completion, iterations);
  if (!ctx.toolPersistence) {
    traceLog(
      ctx.state,
      `iter${iterations} raw length`,
      completion.content.length,
    );
  }
  return { ok: true, completion, tools };
}
