/**
 * LLM token usage type.
 *
 * Kept dependency-free so wire-protocol types (and the Tidepool UI that
 * consumes them) can reference usage without pulling in provider types.
 *
 * @module
 */

/** Token usage statistics from a completion. */
export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly reportedCostUsd?: number;
  /** Separate from provider-reported charges. Uses a dated catalog rate. */
  readonly estimatedCostUsd?: number;
  /** Catalog observation time for an individual estimate, omitted on mixed totals. */
  readonly costEstimateAsOf?: string;
}
