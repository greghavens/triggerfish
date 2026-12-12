/**
 * Agent loop — main LLM iteration cycle.
 *
 * Manages the iterative call-LLM -> parse-tool-calls -> execute -> repeat
 * cycle. Delegates debug logging and types to loop_types.ts, and
 * single-iteration mechanics to loop_iteration.ts.
 *
 * @module
 */

import { autoCompactHistory } from "../compactor/history_compaction.ts";
import { countTokens } from "../compactor/compactor.ts";
import { tryBrowserDecisionTurn } from "./browser_decision_turn.ts";
import { reviewReply } from "../../plugin/reply_review.ts";
import type {
  ClassificationLevel,
  Result,
} from "../../core/types/classification.ts";
import type {
  WorkerBoundaryDecision,
  WorkerBoundaryPhase,
} from "../../core/types/orchestrator.ts";
import type { SessionState } from "../../core/types/session.ts";
import type {
  AgentTurnCheckpoint,
  HistoryEntry,
  ProcessMessageOptions,
  ProcessMessageResult,
} from "../orchestrator/orchestrator_types.ts";
import { MAX_TOOL_ITERATIONS } from "../orchestrator/orchestrator_types.ts";
import {
  addModelUsage,
  type OrchestratorState,
} from "../orchestrator/orchestrator.ts";
import { deliverFinalResponse } from "../dispatch/response_handling.ts";
import { requestedChatTools } from "../dispatch/tool_search.ts";
import { extractText } from "../../core/image/content.ts";
import type { AgentLoopContext } from "./loop_types.ts";
import { buildLlmMessages, historyForRevision, resolveActiveToolList } from "./loop_types.ts";
import { awaitModelCall } from "./llm_streaming.ts";
import {
  callLlmAndRecordUsage,
  dispatchIterationOutcome,
  captureStreamedShellCall,
} from "./loop_iteration.ts";
import { SourceBoundTurn } from "../dispatch/source_bound_turn.ts";
import { createLogger } from "../../core/logger/logger.ts";
import { createThinkingFilter } from "../../core/streaming/think_filter.ts";

const log = createLogger("agent-loop");
const stoppedWorker = { ok: false, error: "The worker was stopped" } as const;

async function checkWorkerBoundary(
  ctx: AgentLoopContext,
  phase: WorkerBoundaryPhase,
): Promise<"proceed" | "steered" | "stopped"> {
  let unadmitted: WorkerBoundaryDecision["protectedSources"];
  try {
    if (ctx.signal?.aborted) return "stopped";
    const decision = await ctx.workerBoundary?.(phase);
    unadmitted = decision?.protectedSources;
    if (ctx.signal?.aborted || decision?.stop) return "stopped";
    if (unadmitted?.length) {
      const sources = ctx.state.sourceBoundTurn;
      if (phase !== "before_model" || !sources || sources.recoverable) return "stopped";
      for (const source of unadmitted) {
        if (!await source.authorize() || ctx.signal?.aborted) return "stopped";
      }
      if (!sources.active) ctx.history = [...ctx.history];
      for (const source of unadmitted) {
        sources.retain(source.authorize);
        ctx.history.push({ role: "user", content: source.text, compactionEvidence: true });
      }
      unadmitted = undefined;
    }
    if (decision?.parentInstructions?.length) {
      ctx.history.push({ role: "user", content: "Updated assignment from the parent chat orchestrator:\n" + decision.parentInstructions.join("\n"), compactionEvidence: true });
      return "steered";
    }
    if (!decision?.instructions?.length) return "proceed";
    ctx.history.push({
      role: "user",
      content: "Operator guidance for this assignment:\n" +
        decision.instructions.join("\n"),
      compactionEvidence: true,
    });
    return "steered";
  } catch {
    return "stopped";
  } finally {
    for (const source of unadmitted ?? []) {
      try {
        await source.defer?.();
      } catch {
        // Cleanup cannot authorize a report or replace the stopped outcome.
      }
    }
  }
}

/** Options for running the agent loop. */
export interface AgentLoopOptions {
  readonly state: OrchestratorState;
  readonly session: SessionState;
  readonly systemPrompt: string;
  readonly history: HistoryEntry[];
  readonly activeUser?: HistoryEntry;
  readonly sessionKey: string;
  readonly targetClassification: ClassificationLevel;
  readonly signal: AbortSignal | undefined;
  readonly onReplyChunk?: ProcessMessageOptions["onReplyChunk"];
  readonly onIterationLimit?: ProcessMessageOptions["onIterationLimit"];
  readonly authorizeToolProgress?: ProcessMessageOptions["authorizeToolProgress"];
  readonly resume?: AgentTurnCheckpoint;
  readonly resumedPendingToolCall?:
    ProcessMessageOptions["resumedPendingToolCall"];
  readonly beforeToolBatch?: ProcessMessageOptions["beforeToolBatch"];
  readonly toolPersistence?: ProcessMessageOptions["toolPersistence"];
  readonly workerBoundary?: ProcessMessageOptions["workerBoundary"];
  readonly onToolDispatchOutcome?:
    ProcessMessageOptions["onToolDispatchOutcome"];
  readonly refreshCommittedHistory?: (
    results: Parameters<
      NonNullable<ProcessMessageOptions["refreshCommittedHistory"]>
    >[0],
  ) => Promise<void>;
  readonly onToolBatchCheckpoint?:
    ProcessMessageOptions["onToolBatchCheckpoint"];
}

/** Build the agent loop context from options. */
function buildAgentLoopContext(opts: AgentLoopOptions): AgentLoopContext {
  const resume = opts.resume;
  const config = opts.state.config;
  return {
    ...opts,
    state: {
      ...opts.state,
      config: typeof config.replyReviewer === "function"
        ? { ...config, replyReviewer: config.replyReviewer() }
        : config,
      sourceBoundTurn: new SourceBoundTurn(
        !!(opts.toolPersistence ||
          opts.beforeToolBatch || opts.onToolDispatchOutcome),
      ),
    },
    tokens: { ...(resume?.tokenUsage ?? { inputTokens: 0, outputTokens: 0 }) },
    nudge: {
      count: resume?.nudgeCount ?? 0,
      eosRetries: resume?.eosRetries ?? 0,
    },
    toolCallHistory: { calls: new Map(resume?.toolCallCounts) },
    discovery: {
      selected: requestedChatTools(
        extractText(
          opts.history.findLast((m) => m.role === "user")?.content ?? "",
        ),
      ),
    },
  };
}

const outputContinuationPrompt =
  "[SYSTEM] The answer reached the output token limit. Continue the same answer from the cut point. Preserve any needed whitespace. Do not repeat the previous text or call tools.";
const maxOutputContinuations = 2;
const maxContinuedOutputCharacters = 256_000;

interface OutputContinuation {
  readonly text: string;
  readonly count: number;
  readonly publishBufferedChunks?: boolean;
}

type IterationStep =
  | { done: true; result: Result<ProcessMessageResult, string> }
  | { done: false; continuation?: OutputContinuation }
  | { done: true; forceTextOnly: true; deadline?: boolean };

function outputLimitError(error: string): IterationStep {
  return { done: true, result: { ok: false, error } };
}

/** Execute a single iteration: call LLM, dispatch outcome. */
async function executeIteration(
  ctx: AgentLoopContext,
  iteration: number,
  pending?: AgentLoopOptions["resumedPendingToolCall"],
  deadlineReached?: () => boolean,
  modelSignal?: AbortSignal,
  continuation?: OutputContinuation,
): Promise<IterationStep> {
  if (ctx.workerBoundary) {
    const boundary = await checkWorkerBoundary(ctx, "before_model");
    if (boundary === "stopped") return { done: true, result: stoppedWorker };
    if (boundary === "steered") continuation = undefined;
  }
  const modelContext: AgentLoopContext = modelSignal || ctx.workerBoundary || continuation
    ? {
      ...ctx,
      ...(modelSignal && { signal: modelSignal }),
      ...(continuation && {
        history: [
          ...ctx.history,
          { role: "assistant" as const, content: continuation.text },
          { role: "user" as const, content: outputContinuationPrompt },
        ],
        discovery: { selected: ctx.discovery.selected },
      }),
      ...(ctx.workerBoundary && {
        recheckWorkerBoundary: async () => {
          const sharedHistory = modelContext.history === ctx.history;
          const decision = await checkWorkerBoundary(ctx, "before_model");
          // Follow the detached source history only when the retry started
          // with the shared array. An output continuation owns its own history.
          if (sharedHistory) modelContext.history = ctx.history;
          return decision;
        },
      }),
    }
    : ctx;
  if (
    iteration > 0 && !pending && !continuation && !ctx.state.sourceBoundTurn?.active &&
    ctx.state.config.compactBetweenToolBatches
  ) {
    await autoCompactHistory(
      ctx.history,
      ctx.state.compactor,
      ctx.state.config,
      countTokens(ctx.systemPrompt),
      ctx.session,
      modelContext.signal,
    );
  }
  let streamedShell: ReturnType<typeof captureStreamedShellCall>;
  const llmResult = pending
    ? {
      ok: true as const,
      tools: resolveActiveToolList(ctx.state),
      completion: {
        content: "",
        usage: { inputTokens: 0, outputTokens: 0 },
        toolCalls: [{
          id: pending.id,
          type: "function" as const,
          function: {
            name: pending.name,
            arguments: JSON.stringify(pending.args),
          },
        }],
      },
    }
    : await callLlmAndRecordUsage(
      modelContext,
      iteration,
      continuation ? undefined : (call, tools) => {
        streamedShell = captureStreamedShellCall(modelContext, tools, call);
      },
      continuation !== undefined,
    );
  if (ctx.signal?.aborted) return { done: true, result: stoppedWorker };
  if (deadlineReached?.()) {
    return { done: true, forceTextOnly: true, deadline: true };
  }
  if (!llmResult.ok) return { done: true, result: llmResult.result };
  if (
    ctx.state.sourceBoundTurn?.active &&
    !await ctx.state.sourceBoundTurn.authorize()
  ) {
    return {
      done: true,
      result: { ok: false, error: "The current tool source is unavailable." },
    };
  }
  if (ctx.workerBoundary) {
    const decision = await checkWorkerBoundary(ctx, "before_action");
    if (decision === "stopped") return { done: true, result: stoppedWorker };
    if (decision === "steered") {
      return pending
        ? {
          done: true,
          result: {
            ok: false,
            error: "Worker guidance changed during recovery.",
          },
        }
        : { done: false };
    }
  }
  if (ctx.signal?.aborted) return { done: true, result: stoppedWorker };
  if (deadlineReached?.()) {
    return { done: true, forceTextOnly: true, deadline: true };
  }
  let completion = llmResult.completion;
  if (completion.finishReason === "length" || continuation) {
    if (
      streamedShell || completion.toolInputObserved ||
      completion.toolCalls?.length || completion.finishReason === "tool_calls"
    ) return outputLimitError("The model output ended with incomplete tool input. No tool call from that response was dispatched.");

    const filter = createThinkingFilter(false);
    const { visible } = filter.filter(completion.content);
    const emptyStop = continuation !== undefined &&
      completion.finishReason === "stop" && !completion.content.trim();
    if (filter.isThinking || (!visible.trim() && !emptyStop)) {
      return outputLimitError("The model reached its output limit without a complete visible text segment.");
    }
    const prefix = continuation?.text ?? "";
    const text = emptyStop
      ? prefix
      : prefix && visible.startsWith(prefix)
      ? visible
      : prefix + visible;
    if (text.length > maxContinuedOutputCharacters) {
      return outputLimitError("The answer exceeded the text continuation limit.");
    }
    if (completion.finishReason === "length") {
      const count = (continuation?.count ?? 0) + 1;
      if (count > maxOutputContinuations || iteration >= resolveMaxIterations(ctx.state)) {
        return outputLimitError("The response is still truncated after the available output token limit continuations.");
      }
      return {
        done: false,
        continuation: {
          text,
          count,
          publishBufferedChunks: continuation
            ? continuation.publishBufferedChunks
            : completion.publishBufferedChunks,
        },
      };
    }
    if (completion.finishReason !== undefined && completion.finishReason !== "stop") {
      return outputLimitError("The continued model response did not finish normally.");
    }
    completion = {
      content: text,
      usage: completion.usage,
      finishReason: completion.finishReason,
      provider: completion.provider,
      model: completion.model,
      publishBufferedChunks: continuation?.publishBufferedChunks,
    };
  }
  const outcome = await dispatchIterationOutcome(ctx, {
    completion,
    tools: llmResult.tools,
    iteration,
    streamedShell,
  });
  if (outcome.action === "continue") return { done: false };
  if (outcome.action === "force_text_only") {
    return { done: true, forceTextOnly: true };
  }
  return { done: true, result: outcome.result };
}

/** Resolve the effective iteration limit from orchestrator config. */
function resolveMaxIterations(state: OrchestratorState): number {
  return state.config.getMaxIterations?.() ?? state.config.maxIterations ??
    MAX_TOOL_ITERATIONS;
}

/**
 * Force a final text-only LLM call when the iteration limit is reached.
 *
 * Sends the accumulated history with no tools available, so the LLM
 * must produce a text summary of its findings instead of more tool calls.
 */
async function forceTextOnlyResponse(
  ctx: AgentLoopContext,
  deadline = false,
  onReport?: () => void,
): Promise<Result<ProcessMessageResult, string>> {
  if (ctx.signal?.aborted) return stoppedWorker;
  const timeout = deadline
    ? ctx.state.config.getTaskTimeoutWrapup?.()
    : undefined;
  const wrapup = deadline
    ? timeout?.prompt
    : ctx.state.config.getIterationWrapupPrompt?.();
  const reason = deadline ? "Task deadline" : "Iteration limit";
  ctx.history.push({
    role: "user",
    content: `[SYSTEM] ${reason} reached. Respond NOW with your findings ` +
      "based on the information gathered so far. Do not attempt any more tool calls." +
      (wrapup ? "\n" + wrapup : ""),
  });
  const finalizationDeadline = deadline
    ? AbortSignal.timeout(15_000)
    : undefined;
  const signal = finalizationDeadline && ctx.signal
    ? AbortSignal.any([ctx.signal, finalizationDeadline])
    : finalizationDeadline ?? ctx.signal;
  async function complete() {
    const registry = ctx.state.config.providerRegistry;
    const taint = ctx.state.config.getSessionTaint?.() ??
      (registry.requireExactClassification ? ctx.session.taint : "PUBLIC");
    const provider = registry.getForClassification(taint) ??
      (registry.requireExactClassification ? undefined : registry.getDefault());
    if (!provider) throw new Error("The approved model route is unavailable.");
    if (
      ctx.state.sourceBoundTurn?.active &&
      !await ctx.state.sourceBoundTurn.authorize()
    ) throw new Error("The current tool source is unavailable.");
    const messages = buildLlmMessages(ctx.systemPrompt, historyForRevision(ctx), provider, ctx.activeUser, await ctx.state.config.readChatResults?.(), !!ctx.state.config.readChatResults);
    return await awaitModelCall(
      () => provider.complete(messages, [], {
        sessionId: ctx.sessionKey,
        signal,
        modelUsageClassification: taint,
      }),
      signal,
    );
  }
  let completion;
  try {
    if (
      ctx.workerBoundary &&
      await checkWorkerBoundary(ctx, "before_model") === "stopped"
    ) return stoppedWorker;
    completion = await complete();
    for (
      let attempts = 1;
      !signal?.aborted && !completion.content.trim() &&
      completion.finishReason !== "length" &&
      attempts < (timeout?.maxAttempts ?? 1);
      attempts++
    ) {
      if (
        ctx.workerBoundary &&
        await checkWorkerBoundary(ctx, "before_model") === "stopped"
      ) return stoppedWorker;
      addModelUsage(ctx.tokens, completion.usage);
      completion = await complete();
    }
    if (ctx.workerBoundary) {
      const decision = await checkWorkerBoundary(ctx, "before_action");
      if (decision === "stopped") return stoppedWorker;
      if (decision === "steered") {
        addModelUsage(ctx.tokens, completion.usage);
        completion = await complete();
        const next = await checkWorkerBoundary(ctx, "before_action");
        if (next === "stopped") return stoppedWorker;
        if (next === "steered") {
          return {
            ok: false,
            error:
              "The worker reached its iteration limit while applying operator guidance",
          };
        }
      }
    }
    if (completion.finishReason === "length") {
      return { ok: false, error: "The final response reached its output token limit." };
    }
    if (!deadline && !signal?.aborted) {
      const feedback = await reviewReply(ctx, completion.content, completion);
      if (feedback) {
        addModelUsage(ctx.tokens, completion.usage);
        ctx.nudge.revision = { at: ctx.history.length, callId: crypto.randomUUID(), draft: completion.content, feedback };
        completion = await complete();
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, error: "Final response was interrupted" };
    }
    if (
      !ctx.toolPersistence && !ctx.workerBoundary &&
      !ctx.state.sourceBoundTurn?.active
    ) throw error;
    return { ok: false, error: "The protected model call failed" };
  }
  if (signal?.aborted) {
    return { ok: false, error: "Final response was interrupted" };
  }
  if (completion.finishReason === "length") {
    return { ok: false, error: "The final response reached its output token limit." };
  }
  const response = completion.content.trim();
  log.debug("Forced text-only response at iteration limit", {
    operation: "forceTextOnlyResponse",
    responseLength: response.length,
  });
  if (response.length > 0) {
    const tokenUsage = { ...ctx.tokens };
    addModelUsage(tokenUsage, completion.usage);
    // The forced answer is the turn's final response: deliver and persist it
    // like one. It passes repetition dedupe and the PRE_OUTPUT hook, whose
    // audit includes the text. Unprotected turns pass a nudge count of 0 so
    // the exhausted-nudge fallback never replaces the forced answer; protected
    // turns keep applying it. A hook denial or an abort returns
    // deliverFinalResponse's errors ("Output blocked by policy" or the hook
    // message, and "Operation cancelled by user").
    const persistResponse = !ctx.toolPersistence && !ctx.workerBoundary &&
      !ctx.state.sourceBoundTurn?.active;
    const delivered = await deliverFinalResponse(
      response,
      { content: response },
      false,
      persistResponse ? 0 : ctx.nudge.count,
      ctx.state,
      ctx.session,
      ctx.history,
      ctx.targetClassification,
      tokenUsage,
      persistResponse,
      signal,
    );
    if (delivered?.ok) onReport?.();
    return delivered ?? { ok: false, error: "No response generated" };
  }
  onReport?.();
  return {
    ok: false,
    error: "Agent loop exceeded maximum tool call iterations",
  };
}

/** The main agent loop: call LLM, parse tool calls, execute, repeat. */
export async function orchestrateAgentLoop(
  opts: AgentLoopOptions,
): Promise<Result<ProcessMessageResult, string>> {
  const ctx = buildAgentLoopContext(opts);
  const limit = resolveMaxIterations(opts.state);
  const duration = opts.state.config.getTaskTimeoutWrapup?.()?.durationMs;
  const deadline = duration !== undefined
    ? performance.now() + duration
    : undefined;
  const modelDeadline = duration !== undefined
    ? AbortSignal.timeout(duration)
    : undefined;
  const modelSignal = modelDeadline && opts.signal
    ? AbortSignal.any([opts.signal, modelDeadline])
    : modelDeadline;
  const deadlineReached = () =>
    deadline !== undefined && performance.now() >= deadline;
  if (!opts.resume && !opts.resumedPendingToolCall) {
    const browser = await tryBrowserDecisionTurn(
      modelSignal ? { ...ctx, signal: modelSignal } : ctx,
      limit,
    );
    if (browser) return browser;
  }
  let continuation: OutputContinuation | undefined;
  for (let i = (opts.resume?.completedIterations ?? 0) + 1; i <= limit; i++) {
    if (opts.signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
    if (deadlineReached()) return forceTextOnlyResponse(ctx, true);
    const pending = i === (opts.resume?.completedIterations ?? 0) + 1
      ? opts.resumedPendingToolCall
      : undefined;
    const step = await executeIteration(
      ctx,
      i,
      pending,
      deadlineReached,
      modelSignal,
      continuation,
    );
    if (!step.done) {
      continuation = step.continuation;
      continue;
    }
    if ("forceTextOnly" in step) {
      if (step.deadline || deadlineReached()) {
        return forceTextOnlyResponse(ctx, true);
      }
      log.info(
        "Nudges exhausted after tool calls — forcing text-only response",
        {
          operation: "runAgentLoop",
          iteration: i,
          toolCallsMade: ctx.toolCallHistory.calls.size,
        },
      );
      return forceTextOnlyResponse(ctx);
    }
    return step.result;
  }
  if (opts.signal?.aborted) return { ok: false, error: "Operation cancelled by user" };
  if (deadlineReached()) return forceTextOnlyResponse(ctx, true);
  return forceTextOnlyResponse(ctx, false, () => opts.onIterationLimit?.(limit));
}

/** @deprecated Use orchestrateAgentLoop instead */
export const runAgentLoop = orchestrateAgentLoop;
