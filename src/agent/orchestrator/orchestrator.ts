/**
 * Agent orchestrator — factory and public API.
 *
 * Creates an Orchestrator instance that implements the agent loop:
 * receive messages, fire enforcement hooks, build LLM context with SPINE.md,
 * call the LLM provider, execute tool calls, and return policy-checked responses.
 *
 * Implementation is split across domain-specific modules:
 * - tool_format.ts: Tool definition conversion and call parsing
 * - access_control.ts: Tool access enforcement and executor wrapping
 * - security_context.ts: PRE_TOOL_CALL hook input assembly
 * - system_prompt.ts: SPINE.md loading and prompt assembly
 * - vision_fallback.ts: Image description for non-vision models
 * - response_handling.ts: Response quality and final response processing
 * - tool_dispatch.ts: Full tool call dispatch pipeline
 * - agent_loop.ts: Main LLM iteration cycle
 * - agent_turn.ts: Turn entry point and preconditions
 * - history_compaction.ts: Session history compaction
 *
 * @module
 */

import { createSessionToolRegistry } from "../dispatch/session_tools.ts";
import { resolveActiveToolList } from "../loop/loop_types.ts";
import { orchestrateToolCallBatch } from "../dispatch/tool_dispatch.ts";
import { evaluatePreOutputHook } from "../dispatch/response_handling.ts";
import type {
  ParsedToolCall,
  ProcessMessageOptions,
} from "./orchestrator_types.ts";
import { canFlowTo } from "../../core/types/classification.ts";
import type { SessionId } from "../../core/types/session.ts";
import { createLogger } from "../../core/logger/mod.ts";
import type { LlmProvider, LlmUsage } from "../llm.ts";
import { createCompactor } from "../compactor/compactor.ts";
import type { Compactor } from "../compactor/compactor.ts";
import type { PlanManager } from "../plan/plan.ts";
import { wrapToolExecutorWithEnforcement } from "../dispatch/access_control.ts";
import {
  buildReadMoreToolDefinition,
  ResponseCache,
} from "../dispatch/response_cap.ts";
import { orchestrateAgentTurn } from "../loop/agent_turn.ts";
import { compactionPolicy, compactSessionHistory } from "../compactor/history_compaction.ts";
import type {
  ActiveSkillContext,
  HistoryEntry,
  Orchestrator,
  OrchestratorConfig,
  OrchestratorEventCallback,
  ToolDefinition,
  ToolExecutor,
} from "./orchestrator_types.ts";

// Re-export full public API from types module for backward compatibility
export type {
  ActiveSkillContext,
  ClassificationMapConfig,
  HistoryEntry,
  Orchestrator,
  OrchestratorConfig,
  OrchestratorEvent,
  OrchestratorEventCallback,
  ParsedToolCall,
  ProcessMessageOptions,
  ProcessMessageResult,
  ToolDefinition,
  ToolExecutor,
} from "./orchestrator_types.ts";

export {
  DEFAULT_SYSTEM_PROMPT,
  LEAKED_INTENT_PATTERN,
  mapToolPrefixClassifications,
  MAX_TOOL_ITERATIONS,
  SOFT_LIMIT_ITERATIONS,
} from "./orchestrator_types.ts";

// ─── Shared internal types ───────────────────────────────────────────────────

/** Mutable per-iteration token accumulator. */
export interface TokenAccumulator {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
  reportedCostUsd?: number;
  estimatedCostUsd?: number;
}

/** Add the usage reported by one model call to a turn. */
export function addModelUsage(total: TokenAccumulator, usage: LlmUsage): void {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  for (
    const field of [
      "cachedInputTokens",
      "cacheWriteInputTokens",
      "reasoningTokens",
      "reportedCostUsd",
      "estimatedCostUsd",
    ] as const
  ) {
    if (usage[field] !== undefined &&
      !(field === "estimatedCostUsd" && usage.reportedCostUsd !== undefined)) {
      total[field] = (total[field] ?? 0) + usage[field];
    }
  }
}

/** Shared orchestrator state passed to extracted helpers. */
export interface OrchestratorState {
  readonly imageGeneration?: {
    pending?: import("../../core/image/generated_image.ts").GeneratedImage;
    accepted?: import("../../core/image/generated_image.ts").GeneratedImage;
    busy?: boolean;
    requested?: boolean;
  };
  readonly meshGeneration?: {
    readonly referenceImages?: readonly { readonly media_type: string; readonly data: string }[];
    requested?: boolean;
  };
  readonly sourceBoundTurn?:
    import("../dispatch/source_bound_turn.ts").SourceBoundTurn;
  readonly config: OrchestratorConfig;
  readonly baseTools: readonly ToolDefinition[];
  readonly getExtraTools: (() => readonly ToolDefinition[]) | undefined;
  readonly getExtraSystemPromptSections:
    | (() => readonly string[] | Promise<readonly string[]>)
    | undefined;
  readonly baseSystemPromptSections: readonly string[];
  readonly planManager: PlanManager | undefined;
  readonly visionProvider: LlmProvider | undefined;
  readonly emit: OrchestratorEventCallback;
  readonly debug: boolean;
  readonly orchLog: ReturnType<typeof createLogger>;
  readonly compactor: Compactor;
  readonly histories: Map<string, HistoryEntry[]>;
  readonly toolExecutor: ToolExecutor | undefined;
  /** Returns the currently active skill context for tool filtering. */
  readonly getActiveSkillContext: (() => ActiveSkillContext | null) | undefined;
  /** Per-session cache for truncated tool responses (read_more pagination). */
  readonly responseCache: ResponseCache;
}

// ─── Orchestrator factory ────────────────────────────────────────────────────

/**
 * Create the compactor with the default provider's context window as the
 * initial budget. The budget is updated dynamically per-session based on
 * the provider selected for that session's taint level, so the initial
 * value here is a reasonable starting point rather than a global minimum.
 */
function initializeCompactor(config: OrchestratorConfig): Compactor {
  const defaultProvider = config.providerRegistry.getDefault();
  const defaultWindow = defaultProvider?.contextWindow;
  const effectiveBudget = config.compactorConfig?.contextBudget ??
    defaultWindow ?? 100_000;
  return createCompactor({
    ...config.compactorConfig,
    contextBudget: effectiveBudget,
  });
}

/** Build the shared orchestrator state from config. */
function buildOrchestratorState(
  config: OrchestratorConfig,
  compactor: Compactor,
  histories: Map<string, HistoryEntry[]>,
): OrchestratorState {
  const responseCache = new ResponseCache();
  const readMoreTool = buildReadMoreToolDefinition();
  return {
    config,
    baseTools: [...(config.tools ?? []), readMoreTool],
    getExtraTools: config.getExtraTools,
    getExtraSystemPromptSections: config.getExtraSystemPromptSections,
    baseSystemPromptSections: config.systemPromptSections ?? [],
    planManager: config.planManager,
    visionProvider: config.getVisionProvider
      ? config.getVisionProvider()
      : config.visionProvider,
    emit: config.onEvent ?? (() => {}),
    debug: config.getDebug ? config.getDebug() : config.debug ?? false,
    orchLog: createLogger("orchestrator"),
    compactor,
    histories,
    toolExecutor: config.toolExecutor
      ? wrapToolExecutorWithEnforcement(config.toolExecutor, config)
      : undefined,
    getActiveSkillContext: config.getActiveSkillContext,
    responseCache,
  };
}

/**
 * Create an agent orchestrator.
 *
 * The orchestrator implements the agent loop:
 * 1. Receive message from channel
 * 2. Fire PRE_CONTEXT_INJECTION hook
 * 3. Build LLM context with SPINE.md as system prompt
 * 4. Send to LLM provider with native tool definitions
 * 5. Parse native tool calls from provider response
 * 6. If tool calls found: execute each, append results, call LLM again
 * 7. Repeat until no more tool calls (or max iterations)
 * 8. Fire PRE_OUTPUT on final text response
 * 9. Return response
 *
 * @param config - Orchestrator configuration
 * @returns An Orchestrator instance
 */
export function createOrchestrator(config: OrchestratorConfig) {
  const histories = new Map<string, HistoryEntry[]>();
  const compactor = initializeCompactor(config);
  const state = buildOrchestratorState(config, compactor, histories);
  const toolLifetimes = new Map<SessionId, AbortController>();
  function retireSessionTools(id: SessionId) {
    toolLifetimes.get(id)?.abort();
    toolLifetimes.delete(id);
  }

  const orchestrator: Orchestrator = {
    executeAgentTurn: (options) => orchestrateAgentTurn(state, options),
    getHistory: (id) => histories.get(id as string) ?? [],
    clearHistory: (id) => {
      retireSessionTools(id);
      state.responseCache.clearSession(id);
      histories.delete(id as string);
    },
    compactHistory: (id, session) => {
      const taint = config.getSessionTaint?.() ?? session?.taint ?? "PUBLIC";
      const registry = config.providerRegistry;
      const signal = toolLifetimes.get(id)?.signal ?? new AbortController().signal;
      const policy = session && session.id === id ? compactionPolicy(config, { ...session, taint }, signal, () => !config.isToolSessionCurrent || config.isToolSessionCurrent(id)) : undefined;
      return compactSessionHistory(
        id,
        histories,
        registry.snapshotForTurn?.() ?? registry,
        compactor,
        taint,
        signal,
        policy,
      );
    },
  };
  return {
    ...orchestrator,
    /** Resolve a model-facing tool for a trusted session. The handle exposes only policy-checked invocation. */
    getSessionTool(
      name: string,
      session: ProcessMessageOptions["session"],
      signal?: AbortSignal,
    ) {
      const lifetime = toolLifetimes.get(session.id) ?? new AbortController();
      const tool = createSessionToolRegistry({
        orchestratorState: state,
        session,
        sessionKey: session.id,
        approvalTurnSignal: signal,
        signal: signal
          ? AbortSignal.any([signal, lifetime.signal])
          : lifetime.signal,
      }).get(name);
      if (tool) toolLifetimes.set(session.id, lifetime);
      return tool;
    },
    /** Retain the verified prefix, or clear if later compaction replaced it. */
    retainHistoryPrefix(sessionId: SessionId, prefix: readonly HistoryEntry[]) {
      retireSessionTools(sessionId);
      const key = sessionId as string;
      state.responseCache.clearSession(key);
      const history = histories.get(key);
      if (history && prefix.every((entry, index) => history[index] === entry)) {
        histories.set(key, history.slice(0, prefix.length));
      } else {
        histories.delete(key);
      }
    },
    async executeOperatorTool(
      call: ParsedToolCall,
      {
        session,
        targetClassification,
        signal,
        suppressToolEvents,
        requireActiveTool,
      }:
        & Omit<
          ProcessMessageOptions,
          "message"
        >
        & {
          readonly suppressToolEvents?: boolean;
          readonly requireActiveTool?: boolean;
        },
    ) {
      // The authenticated workflow UI consumes a structured run receipt. Its
      // output hook must see the full authorized JSON before the UI reads status.
      const controlState =
        !requireActiveTool && config.isOwnerSession?.() === true &&
          (call.name === "healthcheck" || call.name === "operator_runs")
          ? { ...state, getActiveSkillContext: undefined }
          : state;
      const operatorState = suppressToolEvents
        ? {
          ...controlState,
          emit: () => {},
          config: requireActiveTool && call.name === "workflow_run"
            ? { ...config, maxToolResponseChars: Number.MAX_SAFE_INTEGER }
            : config,
        }
        : controlState;
      const result = await orchestrateToolCallBatch(
        [call],
        operatorState,
        session,
        session.id,
        targetClassification,
        signal,
        undefined,
        undefined,
        undefined,
        resolveActiveToolList(operatorState),
      );
      if (!result.ok) return result;
      if (result.value.results[0].blocked) {
        return { ok: false as const, error: "Tool execution was blocked." };
      }
      const text = result.value.results[0].content;
      const taint = config.getSessionTaint?.() ?? session.taint;
      if (!canFlowTo(taint, targetClassification)) {
        return { ok: false as const, error: "Output blocked by policy" };
      }
      const output = await evaluatePreOutputHook(
        config,
        session,
        text,
        targetClassification,
        true,
      );
      const verify = result.value.results[0].reauthorize;
      if (output.ok && verify && !await verify()) {
        return {
          ok: false as const,
          error: "The tool source permission changed.",
        };
      }
      return output.ok ? { ok: true as const, value: text } : output;
    },
    listRegisteredTools() {
      return resolveActiveToolList(state);
    },
  };
}
