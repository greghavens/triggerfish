/**
 * LLM provider type abstractions.
 *
 * Defines the interfaces for LLM completions and provider registry.
 * Extracted into core so that tools/, models/, gateway/, and agent/
 * can all depend on these types without circular imports.
 *
 * The factory function `createProviderRegistry()` remains in agent/llm.ts
 * since it is implementation, not interface.
 *
 * @module
 */

import type { ClassificationLevel } from "./classification.ts";
import type { LlmUsage } from "./llm_usage.ts";

export type { LlmUsage } from "./llm_usage.ts";

/** A single message in a conversation. */
export interface LlmMessage {
  readonly role: string;
  readonly content: string | unknown;
}

/** The operator's rating of a gateway-backed assistant reply. */
export type ResponseVote = "up" | "down";

export class ResponseFeedbackUnavailable extends Error {}

export interface ResponseFeedbackRef {
  readonly id: string;
  /** Fingerprint of the trusted endpoint which issued the response ID. */
  readonly gateway: string;
}

/** Result of an LLM completion call. */
export interface LlmCompletionResult {
  readonly content: string;
  readonly toolCalls: readonly unknown[];
  /** A provider reported tool input, possibly without a complete call. */
  readonly toolInputObserved?: true;
  readonly responseFeedback?: ResponseFeedbackRef;
  readonly usage: LlmUsage;
  /** Provider-reported stop reason (e.g. "stop", "length", "tool_calls"). */
  readonly finishReason?: string;
  /**
   * Reasoning/thinking text accumulated from the provider's separate
   * reasoning channel, if it exposed one. Kept out of `content` so it is
   * never rendered as the visible response.
   */
  readonly reasoning?: string;
  /**
   * Provider-native reasoning blocks, opaque to everything above the
   * provider. Anthropic thinking blocks are signed and must be replayed
   * byte-identical, so the display string in `reasoning` cannot stand in
   * for them.
   */
  readonly reasoningBlocks?: readonly unknown[];
}

/** A chunk yielded during streaming. */
export interface LlmStreamChunk {
  /** Incremental text content (may be empty for non-text chunks). */
  readonly text: string;
  /**
   * Incremental reasoning/thinking content surfaced separately from visible
   * text. Populated when the provider stream includes a distinct reasoning
   * channel (OpenAI-compat `reasoning_content`, Anthropic thinking blocks,
   * etc.). Consumers should route this to a thinking UI surface, never to
   * the visible response stream. It is replayed to the provider for the
   * remainder of the current turn only — see
   * `agent/providers/reasoning_history.ts`.
   */
  readonly reasoning?: string;
  /** Whether this is the final chunk. */
  readonly done: boolean;
  /** An immutable, fully assembled native tool call, also present in the final batch. */
  readonly completedToolCall?: unknown;
  /** A provider reported tool input, possibly without a complete call. */
  readonly toolInputObserved?: true;
  /** Gateway feedback capability attached to the terminal chunk. */
  readonly responseFeedback?: ResponseFeedbackRef;
  /** Usage statistics, available on the final chunk. */
  readonly usage?: LlmUsage;
  /** Tool calls from the LLM, available on the done:true chunk. */
  readonly toolCalls?: readonly unknown[];
  /**
   * Provider-native reasoning blocks, available on the done:true chunk.
   * Carries the signed Anthropic thinking blocks that must be replayed
   * verbatim; the incremental `reasoning` text is display only.
   */
  readonly reasoningBlocks?: readonly unknown[];
  /** Provider-reported stop reason, available on the done:true chunk. */
  readonly finishReason?: string;
}

/**
 * Interface for LLM completion providers.
 *
 * Each provider normalizes to/from the common message format.
 * Implementations exist per provider (Anthropic, OpenAI, Google, Local, OpenRouter, ZenMux).
 */
export interface LlmProvider {
  canRateResponse?(reference: ResponseFeedbackRef): Promise<boolean>;
  submitResponseFeedback?(response: ResponseFeedbackRef, vote: ResponseVote): Promise<void>;
  generateImage?(prompt: string, sessionId: string, signal?: AbortSignal): Promise<import("../image/generated_image.ts").GeneratedImage>;
  /** Provider name identifier. */
  readonly name: string;
  /** Whether this provider supports streaming responses. */
  readonly supportsStreaming: boolean;
  /**
   * Model identifier this provider instance is configured to serve.
   * Recorded per turn so a trace shows which model actually answered when
   * failover or classification routing swaps providers mid-session.
   */
  readonly model?: string;
  /** Model context window size in tokens, if known. */
  readonly contextWindow?: number;
  readonly variant?: string;
  readonly variants?: readonly string[];
  forVariant?(variant: string): LlmProvider | undefined;
  /** Check the provider's credentials and endpoint without requesting inference. */
  checkConnection?(): Promise<ProviderConnectionHealth>;
  /** Optional first-turn decision route for a Sentinel operator's case status request. */
  selectOperatorStatusTool?(
    offered: readonly import("./tool.ts").ToolDefinition[],
    signal?: AbortSignal,
    onHandoffUsage?: (usage: LlmUsage) => void,
  ): Promise<(LlmCompletionResult & { provider: string; model: string }) | undefined>;
  /** Send messages to the LLM and receive a completion response. */
  complete(
    messages: readonly LlmMessage[],
    tools: readonly unknown[],
    options: Record<string, unknown>,
  ): Promise<LlmCompletionResult>;
  /** Stream a response from the LLM, yielding incremental chunks. */
  stream?(
    messages: readonly LlmMessage[],
    tools: readonly unknown[],
    options: Record<string, unknown>,
  ): AsyncIterable<LlmStreamChunk>;
}

export type ProviderConnectionHealth =
  | "authenticated"
  | "unauthorized"
  | "offline";

/**
 * Registry for managing multiple LLM providers.
 *
 * Supports registering providers by name, retrieving them, and setting
 * a default provider for use when no specific provider is requested.
 * Optionally supports per-classification-level provider overrides.
 */
export interface LlmProviderRegistry {
  /** Resolve operator-selected provider bindings once for a new turn. */
  readonly snapshotForTurn?: (
    priorRouteIdentity?: string,
  ) => LlmProviderRegistry;
  /** Opaque identity of a resolved and authorized snapshot. */
  readonly modelRouteIdentity?: string;
  /** Selected model binding forbids borrowing the default provider. */
  readonly requireExactClassification?: boolean;
  /** Register a provider. Replaces any existing provider with the same name. */
  register(provider: LlmProvider): void;
  /** Get a provider by name, or undefined if not registered. */
  get(name: string): LlmProvider | undefined;
  /** Register an additional configured model under the same provider name. */
  registerModel?(provider: LlmProvider): void;
  /** List configured chat models, including the provider's default. */
  listModels?(): readonly LlmProvider[];
  /** Install a validated provider configuration for subsequent turns. */
  replaceConfiguration?(replacement: LlmProviderRegistry): void;
  setSystemOne?(provider: import("./system_one.ts").SystemOneProvider | undefined): void;
  getSystemOne?(): import("./system_one.ts").SystemOneProvider | undefined;
  setPublicCompactionModel?(provider: LlmProvider): void;
  getPublicCompactionModel?(): LlmProvider | undefined;
  /** Set the default provider by name. The provider must already be registered. */
  setDefault(name: string, model?: string, variant?: string): void;
  /** Get the default provider, or undefined if none set. */
  getDefault(): LlmProvider | undefined;
  /** Register a provider override for a specific classification level. */
  registerClassificationOverride(
    level: ClassificationLevel,
    provider: LlmProvider,
  ): void;
  /** Resolve an explicitly authorized classification route without a default fallback. */
  getClassificationOverride?(
    level: ClassificationLevel,
  ): LlmProvider | undefined;
  /**
   * Get the provider for a given classification level.
   * Falls back to getDefault() if no override is registered for this level.
   */
  getForClassification(level: ClassificationLevel): LlmProvider | undefined;
}
