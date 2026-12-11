/**
 * Agent loop types and debug logging helpers.
 *
 * Defines the context, outcome, and accumulator types used across
 * the agent loop modules, plus trace-level logging utilities.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../core/types/classification.ts";
import type { SessionState } from "../../core/types/session.ts";
import { socketPermitsOwnerTools } from "../../core/owner_socket.ts";
import { isTerminalTool } from "../../core/terminal_tool.ts";
import {
  extractText,
  hasImages,
  MAX_IMAGE_BYTES,
} from "../../core/image/content.ts";
import { modelChatContent } from "../../core/image/chat_file_text.ts";
import type {
  HistoryEntry,
  ProcessMessageOptions,
  ProcessMessageResult,
  ToolDefinition,
} from "../orchestrator/orchestrator_types.ts";
import type {
  OrchestratorState,
  TokenAccumulator,
} from "../orchestrator/orchestrator.ts";
import type { LlmMessage, LlmProvider } from "../llm.ts";

// ─── Debug logging ───────────────────────────────────────────────────────────

/** Minimal debug sink extracted from OrchestratorState. */
interface DebugSink {
  readonly orchLog: OrchestratorState["orchLog"];
  readonly debug: boolean;
}

/** Log to the structured logger at TRACE level. */
export function traceLog(
  sink: DebugSink,
  label: string,
  data: unknown,
): void {
  if (!sink.debug) return;
  const str = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  const preview = str.length > 500
    ? str.slice(0, 500) + `... [${str.length} chars]`
    : str;
  sink.orchLog.trace(`${label}: ${preview}`);
}

/** Log first-iteration debug details (system prompt + history preview). */
export function logFirstIterationDetails(
  sink: DebugSink,
  systemPrompt: string,
  history: readonly HistoryEntry[],
): void {
  if (!sink.debug) return;
  sink.orchLog.trace(
    `=== SYSTEM PROMPT ===\n${systemPrompt}\n=== END SYSTEM PROMPT ===`,
  );
  for (const h of history) {
    const preview = typeof h.content === "string"
      ? h.content.slice(0, 100)
      : "(non-string)";
    sink.orchLog.trace(`history ${h.role}: ${preview}`);
  }
}

// ─── LLM message helpers ────────────────────────────────────────────────────

/** Build the LLM messages array from system prompt and history. */
export function imageModelRoute(provider: LlmProvider): string {
  return JSON.stringify([
    provider.name,
    provider.model ?? "",
    provider.variant ?? "",
  ]);
}

export function projectCanvasHistory(
  history: readonly HistoryEntry[],
  activeUser?: HistoryEntry,
  results?: import("../../core/conversation/chat_results.ts").ChatResults,
): HistoryEntry[] {
  const pagedReads = new Set<string>();
  const renders = new Map<string, string>();
  const updates = new Map<string, string>();
  const start = activeUser ? history.indexOf(activeUser) : -1;
  if ((results?.currentRender || results?.currentUpdate) && start >= 0) {
    for (const entry of history.slice(start + 1)) {
      if (entry.role !== "tool" || !entry.tool_call_id ||
          typeof entry.content !== "string") continue;
      const id = /(?:^|\. )Output ID ([\w-]+)\.$/.exec(entry.content)?.[1];
      if (id) renders.set(entry.tool_call_id, id);
      const updated = /^(?:Updated Canvas output ([\w-]+)|Canvas output ([\w-]+) already contains this change\.)$/.exec(entry.content);
      if (updated) updates.set(entry.tool_call_id, updated[1] ?? updated[2]);
    }
  }
  let previousTurn = true;
  const hasPage = (page: string) =>
    !previousTurn && results?.matchesPage?.(page) === true;
  return history.map((entry) => {
    if (entry === activeUser) previousTurn = false;
    if (
      entry.role === "tool" && pagedReads.has(entry.tool_call_id ?? "") &&
      (typeof entry.content !== "string" || !hasPage(entry.content))
    ) {
      return { ...entry, content: "Earlier Canvas page." };
    }
    if (
      entry.role === "user" && entry !== activeUser &&
      typeof entry.content === "string" &&
      entry.content.startsWith("[TOOL_RESULT ") &&
      entry.content.includes('[TOOL_RESULT name="read_canvas_output"]')
    ) {
      return {
        ...entry,
        content: entry.content.replace(
          /(\[TOOL_RESULT name="read_canvas_output"\]\n)([^\n]*)(\n\[\/TOOL_RESULT\])/g,
          (all, start, page, end) =>
            hasPage(page) ? all : start + "Earlier Canvas page." + end,
        ),
      };
    }
    if (entry.role !== "assistant" || !entry.tool_calls) return entry;
    return {
      ...entry,
      tool_calls: entry.tool_calls.map((raw) => {
        if (!raw || typeof raw !== "object") return raw;
        const call = raw as {
          id?: string;
          name?: string;
          function?: { name?: string; arguments?: string };
          input?: unknown;
        };
        const name = call.function?.name ?? call.name ?? "";
        if (name === "read_canvas_output" && call.id) pagedReads.add(call.id);
        if (
          !name.startsWith("tidepool_render_") && name !== "tidepool_output" &&
          name !== "tidepool_update"
        ) return raw;
        const rendered = !previousTurn && call.id ? renders.get(call.id) : undefined;
        const args = !previousTurn && name === "tidepool_output"
          ? results?.currentUpdate?.(
            call.function?.arguments ?? call.input,
            call.id ? updates.get(call.id) : undefined,
          ) ?? {}
          : rendered && name.startsWith("tidepool_render_")
          ? results?.currentRender?.(rendered, name, call.function?.arguments ?? call.input) ?? {}
          : {};
        return call.function
          ? { ...call, function: { ...call.function, arguments: JSON.stringify(args) } }
          : { ...call, input: args };
      }),
    };
  });
}

export function buildLlmMessages(
  systemPrompt: string,
  history: readonly HistoryEntry[],
  provider?: LlmProvider,
  activeUser?: HistoryEntry,
  chatResults?: import("../../core/conversation/chat_results.ts").ChatResults,
  canvasWorkspace = false,
): LlmMessage[] {
  const route = provider && imageModelRoute(provider);
  let remainingImageBytes = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
  const committed = canvasWorkspace
    ? projectCanvasHistory(history, activeUser, chatResults)
    : history;
  const messages = committed.toReversed().map((item) => {
    const { imageModelRoute: attachedRoute, ...fields } = item;
    const entry = fields.role === "user"
      ? { ...fields, content: modelChatContent(fields.content) }
      : fields;
    if (
      !provider || entry.role !== "user" || typeof entry.content === "string" ||
      !hasImages(entry.content)
    ) return entry;
    const imageBytes = entry.content.reduce(
      (total, block) =>
        total + (block.type === "image" ? block.source.data.length : 0),
      0,
    );
    // The current attachment belongs to this turn. Historical attachments
    // follow only the same route, or Cloud, which can select a vision model.
    if (
      item === activeUser ||
      (imageBytes <= remainingImageBytes &&
        (attachedRoute === route || provider.name === "triggerfish"))
    ) {
      remainingImageBytes -= imageBytes;
      return entry;
    }
    const text = extractText(entry.content);
    return {
      ...entry,
      content: text
        ? text + "\n\n[Earlier image omitted for this model.]"
        : "[Earlier image omitted for this model.]",
    };
  }).reverse();
  if (chatResults) {
    const position = activeUser ? history.indexOf(activeUser) : -1;
    messages.splice(Math.max(0, position), 0, {
      role: "user",
      content: chatResults.content,
    });
  }
  return [{ role: "system", content: systemPrompt }, ...messages];
}

/**
 * The history one model request sends. Rejected drafts, automated review
 * guidance and a worker-bounded turn's transient user data are scoped to this
 * request: they are added to a copy, never to the turn's history.
 */
export function historyForRevision(ctx: AgentLoopContext): readonly HistoryEntry[] {
  const revision = ctx.nudge.revision;
  const transient = ctx.workerBoundary
    ? ctx.state.config.readTransientUserContext?.()
    : undefined;
  if (!revision && transient === undefined) return ctx.history;
  const history = [...ctx.history];
  if (transient !== undefined) {
    // Directly after the active user message, as user data, never system text.
    const active = ctx.activeUser ? history.indexOf(ctx.activeUser) : -1;
    history.splice(active < 0 ? history.length : active + 1, 0, {
      role: "user",
      content: transient,
    });
    if (revision && active >= 0 && revision.at > active) {
      return withRevision(history, revision.at + 1, revision);
    }
  }
  return revision ? withRevision(history, revision.at, revision) : history;
}

function withRevision(
  history: HistoryEntry[],
  at: number,
  revision: NonNullable<NudgeState["revision"]>,
): HistoryEntry[] {
  history.splice(at, 0, {
    role: "assistant",
    content: revision.draft,
    tool_calls: [{ type: "function", id: revision.callId, function: { name: "reply_review", arguments: "{}" } }],
  }, {
    role: "tool",
    tool_call_id: revision.callId,
    content: revision.feedback,
  });
  return history;
}

/** Resolve the live tool list for this iteration, applying skill and role filtering. */
export function resolveActiveToolList(
  state: OrchestratorState,
): readonly ToolDefinition[] {
  const allTools = state.getExtraTools
    ? [...state.baseTools, ...state.getExtraTools()]
    : state.baseTools;

  const afterSkill = applySkillFiltering(allTools, state);
  const isOwner = state.config.isOwnerSession?.();
  const roleTools = state.config.filterTools?.(afterSkill, isOwner ?? true) ??
    afterSkill;
  const visible =
    !socketPermitsOwnerTools() || state.config.isTriggerSession?.()
      ? roleTools.filter((t) =>
        !isTerminalTool(t.name) && !t.mcpTarget?.exactArgumentsDigest &&
        t.name !== "ask_user_question"
      )
      : roleTools;
  if (!visible.some(({ name }) => isTerminalTool(name))) return visible;
  // A skill needs both its declared terminal operation and the underlying shell grant.
  const hasWorkspaceShell = visible.some((tool) =>
    tool.name === "run_command" && state.baseTools.includes(tool)
  );
  return isOwner === true && hasWorkspaceShell
    ? visible
    : visible.filter(({ name }) => !isTerminalTool(name));
}

/** Apply skill-based tool filtering when an active skill context is present. */
function applySkillFiltering(
  tools: readonly ToolDefinition[],
  state: OrchestratorState,
): readonly ToolDefinition[] {
  const activeSkill = state.getActiveSkillContext?.() ?? null;
  if (!activeSkill || activeSkill.requiresTools === null) return tools;

  if (activeSkill.requiresTools.length === 0) {
    return tools.filter((t) => t.name === "read_skill");
  }

  const allowed = new Set(activeSkill.requiresTools);
  return tools.filter((t) => t.name === "read_skill" || allowed.has(t.name));
}

// ─── Tool call loop detection ─────────────────────────────────────────────────

/** Tracks repeated identical tool calls across loop iterations. */
export interface ToolCallHistory {
  /** Map of serialized tool-call key → invocation count. */
  readonly calls: Map<string, number>;
}

/** Threshold at which repeated tool calls trigger a loop nudge. */
export const TOOL_LOOP_THRESHOLD = 3;

/**
 * Tools excluded from repetition detection.
 *
 * `read_more` is a pagination tool designed to be called repeatedly with
 * the same cache_id to page through truncated responses. Firing the
 * repetition nudge on it causes the LLM to abandon the efficient
 * github_repos + read_more path and fall back to CLI commands.
 */
const LOOP_DETECTION_EXEMPT: ReadonlySet<string> = new Set([
  "read_more",
]);

/**
 * Serialize a tool call's name and arguments into a deterministic string key.
 *
 * Arguments are sorted by key name to ensure identical payloads with different
 * key ordering produce the same key.
 */
export function serializeToolCallKey(
  name: string,
  args: Record<string, unknown>,
): string {
  return `${name}:${JSON.stringify(args, Object.keys(args).sort())}`;
}

/**
 * Record tool calls and detect if any call has been repeated at or above the threshold.
 *
 * Mutates the history's call map. Returns true if a loop was detected.
 * Pagination tools (read_more) are exempt — they are designed to be
 * called repeatedly with the same arguments.
 */
export function recordToolCallsAndDetectLoop(
  history: ToolCallHistory,
  calls: readonly {
    readonly name: string;
    readonly args: Record<string, unknown>;
  }[],
): boolean {
  let detected = false;
  for (const call of calls) {
    if (LOOP_DETECTION_EXEMPT.has(call.name)) continue;
    const key = serializeToolCallKey(call.name, call.args);
    const count = (history.calls.get(key) ?? 0) + 1;
    history.calls.set(key, count);
    if (count >= TOOL_LOOP_THRESHOLD) detected = true;
  }
  return detected;
}

// ─── Agent loop types ────────────────────────────────────────────────────────

/** Mutable nudge counter passed between iterations. */
export interface NudgeState {
  reviewed?: boolean;
  revision?: { at: number; callId: string; draft: string; feedback: string };
  count: number;
  /**
   * Number of premature-EOS retries already attempted on this turn.
   *
   * When the model returns an empty completion (no content, no tool calls,
   * not truncated) we retry the LLM call up to {@link MAX_EOS_RETRIES} times
   * without modifying history before falling back to a recovery nudge. Some
   * providers occasionally return an empty stream for transient reasons; a
   * straight retry resolves it without contaminating the prompt.
   */
  eosRetries: number;
}

/** Maximum premature-EOS retries before falling through to nudge logic. */
export const MAX_EOS_RETRIES = 2;

/** Bundled context for a single agent loop iteration. */
export interface AgentLoopContext {
  readonly state: OrchestratorState;
  readonly session: SessionState;
  readonly systemPrompt: string;
  history: HistoryEntry[];
  readonly activeUser?: HistoryEntry;
  readonly sessionKey: string;
  readonly targetClassification: ClassificationLevel;
  readonly signal: AbortSignal | undefined;
  readonly onReplyChunk?: ProcessMessageOptions["onReplyChunk"];
  readonly authorizeToolProgress?: ProcessMessageOptions["authorizeToolProgress"];
  readonly beforeToolBatch?: ProcessMessageOptions["beforeToolBatch"];
  readonly toolPersistence?: ProcessMessageOptions["toolPersistence"];
  readonly workerBoundary?: ProcessMessageOptions["workerBoundary"];
  /**
   * Re-run the worker's before_model boundary ahead of a rebuilt model call.
   * Pending guidance is delivered into history, a stop is honored.
   */
  readonly recheckWorkerBoundary?: () => Promise<
    "proceed" | "steered" | "stopped"
  >;
  readonly onToolDispatchOutcome?:
    ProcessMessageOptions["onToolDispatchOutcome"];
  readonly refreshCommittedHistory?: (
    results: Parameters<
      NonNullable<ProcessMessageOptions["refreshCommittedHistory"]>
    >[0],
  ) => Promise<void>;
  readonly onToolBatchCheckpoint?:
    ProcessMessageOptions["onToolBatchCheckpoint"];
  readonly tokens: TokenAccumulator;
  readonly nudge: NudgeState;
  readonly toolCallHistory: ToolCallHistory;
  /** Selected schemas and the model-facing offer are private to this turn. */
  readonly discovery: {
    readonly selected: Set<string>;
    offered?: ReadonlySet<string>;
    /** Exact model-facing names when the dispatch names are projected. */
    presented?: ReadonlySet<string>;
  };
}

/** Result of a single agent loop iteration. */
export type IterationOutcome =
  | { action: "continue" }
  | { action: "return"; result: Result<ProcessMessageResult, string> }
  | { action: "force_text_only" };

/** Successful LLM iteration result. */
export interface LlmIterationResult {
  readonly completion: {
    content: string;
    toolCalls?: readonly unknown[];
    toolInputObserved?: true;
    usage: { inputTokens: number; outputTokens: number };
    finishReason?: string;
    reasoning?: string;
    reasoningBlocks?: readonly unknown[];
    /** Streamed provider content is held until final destination authorization. */
    publishBufferedChunks?: boolean;
    /** Provider that served this call, recorded for trace provenance. */
    provider?: string;
    /** Model the provider reports it is serving, recorded for trace provenance. */
    model?: string;
  };
  readonly tools: readonly ToolDefinition[];
}

/** Result of calling the LLM in the agent loop: success with completion, or abort. */
export type LlmCallOutcome =
  | {
    ok: true;
    completion: LlmIterationResult["completion"];
    tools: LlmIterationResult["tools"];
  }
  | { ok: false; result: Result<ProcessMessageResult, string> };

/** Abort sentinel for cancelled operations. */
export const CANCELLED_RESULT: LlmCallOutcome = {
  ok: false,
  result: { ok: false, error: "Operation cancelled by user" },
};

// ─── Soft-limit helpers ──────────────────────────────────────────────────────

/** Compute the soft limit iteration from max iterations (80% of max). */
export function computeSoftLimit(maxIter: number): number {
  return Math.floor(maxIter * 0.8);
}

/** Inject soft limit warning into history when approaching max iterations. */
export function injectSoftLimitWarning(
  history: HistoryEntry[],
  iterations: number,
  maxIter: number,
): void {
  if (iterations !== computeSoftLimit(maxIter)) return;
  history.push({
    role: "user",
    content:
      `[SYSTEM] You have used many tool calls (${iterations}/${maxIter}). ` +
      `You have ${maxIter - iterations} remaining iterations. ` +
      "Please provide your best answer now based on the information gathered so far. " +
      "If you cannot find what you're looking for, say so rather than continuing to search.",
  });
}
