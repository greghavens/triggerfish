/**
 * Agent loop — main LLM iteration cycle.
 *
 * Manages the iterative call-LLM -> parse-tool-calls -> execute -> repeat
 * cycle. Delegates debug logging and types to loop_types.ts, and
 * single-iteration mechanics to loop_iteration.ts.
 *
 * @module
 */

import { tryBrowserDecisionTurn } from "./browser_decision_turn.ts";
import { reviewReply } from "../../plugin/reply_review.ts";
import type {
  ClassificationLevel,
  Result,
} from "../../core/types/classification.ts";
import type { WorkerBoundaryPhase } from "../../core/types/orchestrator.ts";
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
import {
  deliverFinalResponse,
  evaluatePreOutputHook,
} from "../dispatch/response_handling.ts";
import { requestedChatTools } from "../dispatch/tool_search.ts";
import { extractText } from "../../core/image/content.ts";
import type { AgentLoopContext } from "./loop_types.ts";
import { buildLlmMessages, resolveActiveToolList } from "./loop_types.ts";
import { awaitModelCall } from "./llm_streaming.ts";
import {
  callLlmAndRecordUsage,
  dispatchIterationOutcome,
  startStreamedShellCall,
} from "./loop_iteration.ts";
import { SourceBoundTurn } from "../dispatch/source_bound_turn.ts";
import { createLogger } from "../../core/logger/logger.ts";

const log = createLogger("agent-loop");
const stoppedWorker = { ok: false, error: "The worker was stopped" } as const;

async function checkWorkerBoundary(
  ctx: AgentLoopContext,
  phase: WorkerBoundaryPhase,
): Promise<"proceed" | "steered" | "stopped"> {
  try {
    if (ctx.signal?.aborted) return "stopped";
    const decision = await ctx.workerBoundary?.(phase);
    if (ctx.signal?.aborted || decision?.stop) return "stopped";
    if (decision?.parentInstructions?.length) {
      ctx.history.push({ role: "user", content: "Updated assignment from the parent chat orchestrator:\n" + decision.parentInstructions.join("\n") });
      return "steered";
    }
    if (!decision?.instructions?.length) return "proceed";
    ctx.history.push({
      role: "user",
      content: "Operator guidance for this assignment:\n" +
        decision.instructions.join("\n"),
    });
    return "steered";
  } catch {
    return "stopped";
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

/** Execute a single iteration: call LLM, dispatch outcome. */
async function executeIteration(
  ctx: AgentLoopContext,
  iteration: number,
  pending?: AgentLoopOptions["resumedPendingToolCall"],
  deadlineReached?: () => boolean,
  modelSignal?: AbortSignal,
): Promise<
  | { done: true; result: Result<ProcessMessageResult, string> }
  | { done: false }
  | { done: true; forceTextOnly: true; deadline?: boolean }
> {
  if (
    ctx.workerBoundary &&
    await checkWorkerBoundary(ctx, "before_model") === "stopped"
  ) return { done: true, result: stoppedWorker };
  const modelContext = modelSignal ? { ...ctx, signal: modelSignal } : ctx;
  let streamedShell: ReturnType<typeof startStreamedShellCall>;
  await using _streamedShellCleanup = {
    async [Symbol.asyncDispose]() {
      await streamedShell?.cancel();
    },
  };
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
      (call, tools) => {
        streamedShell = startStreamedShellCall(modelContext, tools, call);
      },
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
  const outcome = await dispatchIterationOutcome(ctx, {
    completion: llmResult.completion,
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
    const messages = buildLlmMessages(ctx.systemPrompt, ctx.history, provider, ctx.activeUser, await ctx.state.config.readChatResults?.(), !!ctx.state.config.readChatResults);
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
    if (!deadline && !signal?.aborted) {
      const feedback = await reviewReply(ctx, completion.content, completion);
      if (feedback) {
        addModelUsage(ctx.tokens, completion.usage);
        ctx.history.push({ role: "assistant", content: completion.content }, {
          role: "user",
          content: feedback,
        });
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
  const response = completion.content.trim();
  log.debug("Forced text-only response at iteration limit", {
    operation: "forceTextOnlyResponse",
    responseLength: response.length,
  });
  if (response.length > 0) {
    const tokenUsage = { ...ctx.tokens };
    addModelUsage(tokenUsage, completion.usage);
    if (
      ctx.toolPersistence || ctx.workerBoundary ||
      ctx.state.sourceBoundTurn?.active
    ) {
      const guarded = await deliverFinalResponse(
        response,
        { content: response },
        false,
        ctx.nudge.count,
        ctx.state,
        ctx.session,
        ctx.history,
        ctx.targetClassification,
        tokenUsage,
        false,
        signal,
      );
      return guarded ?? { ok: false, error: "No response generated" };
    }
    const allowed = await evaluatePreOutputHook(
      ctx.state.config,
      ctx.session,
      response,
      ctx.targetClassification,
      true,
    );
    if (!allowed.ok) return allowed;
    if (signal?.aborted) {
      return { ok: false, error: "Final response was interrupted" };
    }
    ctx.state.emit({ type: "response", text: response });
    return {
      ok: true,
      value: {
        response,
        tokenUsage,
      },
    };
  }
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
    );
    if (!step.done) continue;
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
  return opts.signal?.aborted
    ? { ok: false, error: "Operation cancelled by user" }
    : forceTextOnlyResponse(ctx, deadlineReached());
}

/** @deprecated Use orchestrateAgentLoop instead */
export const runAgentLoop = orchestrateAgentLoop;
