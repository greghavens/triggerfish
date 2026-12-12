/**
 * Orchestrator interface and related message-processing types.
 *
 * Extracted into core so that scheduler/ and other modules can depend
 * on the Orchestrator contract without importing from agent/.
 *
 * @module
 */

import type { LlmProviderRegistry } from "./llm.ts";
import type { ExecutionTraceApprovedPayload } from "../execution_traces.ts";
import type { ClassificationLevel, Result } from "./classification.ts";
import type { SessionId, SessionState } from "./session.ts";
import type { MessageContent } from "../image/content.ts";

/** Unresolved provider arguments supplied to trusted recovery hooks. */
export interface RecoveryToolCall {
  readonly name: string;
  readonly id?: string;
  readonly args: Record<string, unknown>;
  readonly malformed?: true;
}

export interface SavedWorkflowReadDestination {
  readonly url: string;
  readonly caseId: string;
  readonly repository: string;
  readonly workflowId: number;
  readonly evidenceRevision: number;
  readonly taskId: string;
}

/** Root policy checks for an exact underlying saved read. These never dispatch. */
export interface SavedSourceAuthorization {
  readonly signal?: AbortSignal;
  authorizeWorkflowDestination(
    destination: SavedWorkflowReadDestination,
  ): Promise<boolean>;
  authorizeSavedCall(
    call: RecoveryToolCall,
    classification: ClassificationLevel,
  ): Promise<boolean>;
  authorizeSavedResponse(
    name: string,
    text: string,
    classification: ClassificationLevel,
  ): Promise<boolean>;
}

/** Trusted projection for tool data allowed to enter outputs or durable traces. */
export interface RecoveryToolPersistence {
  /** Prepare the durable record. Root policy must pass again before committing it. */
  readonly beforeAuthorizedDispatch?: (
    call: RecoveryToolCall,
    approvedRuleId?: string,
  ) => (() => void) | undefined | Promise<(() => void) | undefined>;
  /** Check an exact replay receipt against the currently applicable approval rule. */
  readonly acceptsSavedApproval?: (
    call: RecoveryToolCall,
    ruleId: string,
  ) => boolean;
  readonly projectCall: (
    call: RecoveryToolCall,
  ) => Record<string, unknown> | undefined;
  readonly projectResult: (
    call: RecoveryToolCall,
    result: { readonly text: string; readonly blocked: boolean },
  ) => string | undefined;
  readonly projectTracePayload?: (
    call: RecoveryToolCall,
    projected: string,
  ) => ExecutionTraceApprovedPayload | undefined;
}

/** Operations available inside a chat workspace delegated to a background worker. */
export const chatWorkerTools: ReadonlySet<string> = new Set([
  "read_file", "edit_file", "write_file", "list_directory", "search_files",
  "tidepool_output", "read_canvas_output",
]);

/** Internal execution boundaries exposed to a trusted worker controller. */
export type WorkerBoundaryPhase =
  | "before_model"
  | "before_action"
  | "before_tool";

export interface WorkerBoundaryDecision {
  readonly stop?: true;
  readonly instructions?: readonly string[];
  /** Transient evidence for an interactive model call. Keep it out of shared history. */
  readonly protectedSources?: readonly {
    readonly text: string;
    readonly authorize: () => Promise<boolean>;
    /** Release a claim rejected before its text is admitted to model history. */
    readonly defer?: () => Promise<void>;
  }[];
  /** Parent guidance is distinct from an operator authorization. At a tool boundary pending guidance defers that call. */
  readonly parentInstructions?: readonly string[];
}

export type WorkerBoundary = (
  phase: WorkerBoundaryPhase,
) => WorkerBoundaryDecision | Promise<WorkerBoundaryDecision>;

/** Sanitized metadata for an actual root tool dispatch. */
export interface ToolDispatchOutcome {
  readonly tool: string;
  readonly approvedPayload?: ExecutionTraceApprovedPayload;
  readonly classification: ClassificationLevel;
  readonly outcome: "returned" | "blocked" | "failed";
}

/** Options for processing a single message. */
export interface ProcessMessageOptions {
  /** Authorize retaining the exact ordinary launch prompt on a definite routing failure. */
  readonly authorizeUnroutedOpening?: () => Promise<boolean>;
  /** Answer this already committed user message at the head of a named chat. */
  readonly savedUserMessageId?: string;
  /** Exact transcript head when a Code prompt is followed by hidden tool records. */
  readonly savedUserMessageHeadId?: string;
  /** Observe the committed new user message after context preparation and before model execution. */
  readonly onPreparedUserMessage?: (
    record: import("../conversation/conversation_types.ts").ConversationRecord,
  ) => Promise<void>;
  readonly workerResultId?: string;
  readonly queuedPromptId?: string;
  readonly triggerInput?: {
    readonly source: string;
    readonly onAccepted: (entry: import("./chat_event.ts").ChatHistoryWireEntry) => void;
  };
  readonly readChatResults?: () => Promise<import("../conversation/chat_results.ts").ChatResults | undefined>;
  readonly session: SessionState;
  readonly message: MessageContent;
  readonly targetClassification: ClassificationLevel;
  /** Optional signal to abort the operation. */
  readonly signal?: AbortSignal;
  /** A trusted destination for policy-authorized, incremental reply text. */
  readonly onReplyChunk?: (text: string) => void;
  /** Report a tool-round cap when the forced final report was delivered or empty. */
  readonly onIterationLimit?: (limit: number) => void;
  /** Reauthorize a scoped conversation before publishing tool-batch progress. */
  readonly authorizeToolProgress?: () => Promise<boolean>;
  /** Validated internal checkpoint for resuming an interrupted turn. */
  readonly resume?: AgentTurnCheckpoint;
  /** Position of the exact initiating user message in trusted resumed history. */
  readonly resumeMessageIndex?: number;
  /** Trusted classification of the approved result frames in the checkpoint. */
  readonly resumeClassification?: ClassificationLevel;
  /** Canonical saved read requests to revalidate without invoking the tools. */
  readonly resumeToolCalls?: readonly (RecoveryToolCall & {
    readonly resultReceipt?: {
      readonly toolCallId: string;
      readonly sha256: string;
    };
  })[];
  /** Additional durable read receipt authorization for the saved exchange only. */
  readonly acceptsSavedReadApproval?:
    RecoveryToolPersistence["acceptsSavedApproval"];
  /** Recheck saved source access after the root hooks authorize the checkpoint. */
  readonly authorizeResumeSources?: (
    signal?: AbortSignal,
    sourceAuthorization?: SavedSourceAuthorization,
  ) => Promise<boolean>;
  /** Exact server-selected unfinished operation to route through root after resume authorization. */
  readonly resumedPendingToolCall?: RecoveryToolCall & { readonly id: string };
  /** Mark the turn uncertain before dispatch, even for calls that cannot be checkpointed. */
  readonly beforeToolBatch?: (
    batch: number,
    calls: readonly RecoveryToolCall[],
  ) => Promise<void>;
  readonly toolPersistence?: RecoveryToolPersistence;
  readonly onToolDispatchOutcome?: (entry: ToolDispatchOutcome) => void;
  /** Return a typed checkpoint result after current call, response, and source authorization. */
  readonly onRestoredToolResult?: (
    entry: ToolDispatchOutcome,
    recordedAt: number,
  ) => void;
  /**
   * Apply trusted instructions before the next provider decision. Instructions
   * arriving before action invalidate the unexecuted provider response.
   * The per-tool boundary accepts stop decisions only.
   */
  readonly workerBoundary?: WorkerBoundary;
  /**
   * Worker-bounded turns only. Transient user data read before every model
   * request of this turn and placed after the turn's active user message. It
   * is never added to history, saved, compacted, summarized, checkpointed or
   * logged, and it never becomes system text. Undefined omits it from that
   * request; the worker boundary decides whether the turn may continue.
   */
  readonly transientUserContext?: () => string | undefined;
  /** Replace only completed-turn context after an authorized tool batch. */
  readonly refreshCommittedHistory?: (
    results: readonly {
      toolName: string;
      content: string;
      blocked?: boolean;
    }[],
    providers: LlmProviderRegistry,
  ) => Promise<readonly HistoryEntry[] | undefined>;
  /** Persist an entire tool batch before another provider call can begin. */
  readonly onToolBatchCheckpoint?: (
    checkpoint: AgentTurnCheckpoint,
  ) => Promise<void>;
}

/**
 * Evidence for one completed provider call, taken from the usage the provider
 * reported. It holds counts and route names only: never prompt text, tool
 * arguments, tool results, or credentials.
 */
export interface ModelCallUsage {
  /** ISO time at which the provider call completed. */
  readonly at: string;
  readonly provider: string;
  readonly model?: string;
  /** Prompt tokens the provider reported for this call. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Cache-read prompt tokens, present only when the provider reported them. */
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly reportedCostUsd?: number;
  readonly estimatedCostUsd?: number;
  readonly costEstimateAsOf?: string;
  /** Context window of the selected route, when the route declares one. */
  readonly contextWindow?: number;
  /** Local tokenizer estimate of the system prompt sent with this call. */
  readonly systemTokensEstimate?: number;
  /** Local tokenizer estimate of the tool schemas offered with this call. */
  readonly toolSchemaTokensEstimate?: number;
  /** Number of tool schemas offered with this call. */
  readonly toolsOffered?: number;
  /** Number of tool calls the model requested in this call. */
  readonly toolCallsRequested: number;
}

/** Maximum per-call evidence entries retained for one turn. */
export const MAX_MODEL_CALL_EVIDENCE = 200;

/** Successful response from message processing. */
export interface ProcessMessageResult {
  readonly response: string;
  /**
   * Cumulative token usage across all LLM calls made during this message turn.
   * `calls` lists per-call evidence for the calls recorded by the main model
   * loop. The totals can exceed the sum of `calls`: some calls, such as forced
   * final answers and recovered checkpoints, report totals only.
   */
  readonly tokenUsage: import("./llm.ts").LlmUsage & {
    readonly calls?: readonly ModelCallUsage[];
  };
}

/** A conversation history entry. */
export interface HistoryEntry {
  readonly role: string;
  readonly content: MessageContent;
  /** User-role transport text that represents evidence rather than an owner request. */
  readonly compactionEvidence?: true;
  /** Model binding under which this user image was attached. */
  readonly imageModelRoute?: string;
  /**
   * Native tool calls emitted by the assistant on this turn.
   *
   * Preserved verbatim from the provider response so the model sees its
   * own tool calls (with original IDs) when the history is replayed on
   * subsequent turns. OpenAI Chat Completions requires this field on the
   * assistant message that triggered tool execution — omitting it breaks
   * the call/result pairing and causes models like Kimi K2.5 to repeat
   * calls or go off-rails.
   */
  readonly tool_calls?: readonly unknown[];
  /**
   * Tool-call ID this message is a result for. Present only on
   * `role: "tool"` messages, paired with a `tool_calls[].id` from a
   * preceding assistant message.
   */
  readonly tool_call_id?: string;
  /**
   * Reasoning/thinking text the model produced on this assistant turn.
   *
   * Only the most recent assistant turn's reasoning is replayed to the
   * provider; older turns are stripped at the API boundary. See
   * `agent/providers/reasoning_history.ts` for the rule and why it holds
   * across every reasoning model.
   */
  readonly reasoning?: string;
  /**
   * Provider-native reasoning blocks for this assistant turn. Replayed
   * verbatim by providers that sign them (Anthropic); ignored by the
   * OpenAI-compatible providers, which use `reasoning` instead.
   */
  readonly reasoningBlocks?: readonly unknown[];
}

/** Trusted continuation state after a complete assistant/tool exchange. */
export interface AgentTurnCheckpoint {
  readonly modelRouteIdentity?: string;
  readonly history: readonly HistoryEntry[];
  readonly completedIterations: number;
  readonly tokenUsage: ProcessMessageResult["tokenUsage"];
  readonly nudgeCount: number;
  readonly eosRetries: number;
  readonly toolCallCounts: readonly (readonly [string, number])[];
}

/** Result of conversation compaction. */
export interface CompactResult {
  /** Number of messages before compaction. */
  readonly messagesBefore: number;
  /** Number of messages after compaction. */
  readonly messagesAfter: number;
  /** Estimated tokens before compaction. */
  readonly tokensBefore: number;
  /** Estimated tokens after compaction. */
  readonly tokensAfter: number;
}

/** The orchestrator interface for processing messages. */
export interface Orchestrator {
  /** Process a user message through the full agent loop. */
  executeAgentTurn(
    options: ProcessMessageOptions,
  ): Promise<Result<ProcessMessageResult, string>>;
  /** Get conversation history for a session. */
  getHistory(sessionId: SessionId): readonly HistoryEntry[];
  /** Clear conversation history for a session. */
  clearHistory(sessionId: SessionId): void;
  /** Force LLM-based summarization of a session's history. */
  compactHistory(sessionId: SessionId, session?: SessionState): Promise<CompactResult>;
}
