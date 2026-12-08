/**
 * Provider retry decorator with exponential backoff.
 *
 * Wraps any LlmProvider to retry transient HTTP failures (429, 502, 503)
 * before surfacing the error. Applied universally during provider registration
 * so all providers get retry automatically.
 *
 * @module
 */

import type {
  LlmCompletionResult,
  LlmMessage,
  LlmProvider,
  LlmStreamChunk,
} from "../llm.ts";
import { createLogger } from "../../core/logger/logger.ts";

const log = createLogger("provider-retry");

/** HTTP status codes that indicate transient server-side issues. */
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503]);

/** Default retry configuration. */
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_BASE_DELAY_MS = 1000;

/** Options for the retry decorator. */
export interface RetryOptions {
  /** Maximum number of retries (not counting the initial attempt). Default: 2. */
  readonly maxRetries?: number;
  /** Base delay in ms for exponential backoff. Default: 1000. */
  readonly baseDelayMs?: number;
}

/** Check whether an error message contains a retryable HTTP status code. */
export function isRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  for (const code of RETRYABLE_STATUS_CODES) {
    if (err.message.includes(`(${code})`)) return true;
  }
  return false;
}

/** A gateway HTTP error with a display message independent of upstream response text. */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly displayMessage: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message + (retryAfterSeconds ? " Retry after " + retryAfterSeconds + " seconds." : ""));
  }

  allowsRetryAfter(delayMs: number): boolean {
    return (this.retryAfterSeconds ?? 0) * 1000 <= delayMs;
  }
}

/** A route already attempted failover for this call. */
export class ModelFailoverExhausted extends Error {
  constructor() {
    super("The approved model route could not complete the request.");
  }
}

/** A streaming response body broke before the provider finished sending it. */
export class ProviderStreamInterrupted extends Error {
  constructor(cause: unknown) {
    super("The model connection dropped before the reply finished.", { cause });
  }
}

/** Recognize structured SDK status and known provider error prefixes. */
export function isTransientModelAvailabilityError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof ModelFailoverExhausted) {
    return false;
  }
  if ("status" in error && typeof error.status === "number") {
    return RETRYABLE_STATUS_CODES.has(error.status);
  }
  return /^[A-Za-z\d ./_-]{1,96}\((?:429|502|503)\)(?::|$)/.test(
    error.message,
  ) ||
    /^OpenRouter request failed after \d+ retries: (?:HTTP|API) (?:429|502|503):/
      .test(error.message);
}

/** Sleep for the given duration, respecting an optional abort signal. */
export function retrySleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Execute an async operation with exponential backoff retry on transient errors.
 *
 * Retries when the error message contains a retryable status code (429, 502, 503).
 * Non-retryable errors are thrown immediately.
 */
export async function invokeWithRetry<T>(
  attempt: () => Promise<T>,
  opts: {
    readonly maxRetries: number;
    readonly baseDelayMs: number;
    readonly providerName: string;
    readonly operation: string;
    readonly signal?: AbortSignal;
  },
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i <= opts.maxRetries; i++) {
    try {
      return await attempt();
    } catch (err) {
      lastError = err;
      if (!isRetryableError(err) || i === opts.maxRetries) {
        throw err;
      }
      const delayMs = opts.baseDelayMs * Math.pow(2, i);
      if (err instanceof ProviderHttpError && !err.allowsRetryAfter(delayMs)) throw err;
      log.warn("Provider request failed with retryable error, retrying", {
        operation: opts.operation,
        provider: opts.providerName,
        attempt: i + 1,
        maxAttempts: opts.maxRetries + 1,
        delayMs,
      });
      await retrySleep(delayMs, opts.signal);
    }
  }
  throw lastError;
}

/**
 * Wrap an LlmProvider with retry logic for transient failures.
 *
 * Streaming retries stop once a chunk has been committed to the caller.
 *
 * @param provider - The provider to wrap
 * @param options - Retry configuration
 * @returns A new LlmProvider with identical interface, plus retry
 */
export function withRetry(
  provider: LlmProvider,
  options?: RetryOptions | (() => RetryOptions | undefined),
): LlmProvider {
  function policy() {
    const selected = typeof options === "function" ? options() : options;
    return {
      maxRetries: selected?.maxRetries ?? DEFAULT_MAX_RETRIES,
      baseDelayMs: selected?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    };
  }

  const retryComplete = (
    messages: readonly LlmMessage[],
    tools: readonly unknown[],
    opts: Record<string, unknown>,
  ): Promise<LlmCompletionResult> => {
    const signal = opts.signal as AbortSignal | undefined;
    return invokeWithRetry(
      () => provider.complete(messages, tools, opts),
      {
        ...policy(),
        providerName: provider.name,
        operation: "complete",
        signal,
      },
    );
  };

  const retryStream = provider.stream
    ? (
      messages: readonly LlmMessage[],
      tools: readonly unknown[],
      opts: Record<string, unknown>,
    ): AsyncIterable<LlmStreamChunk> => {
      return retryStreamConnection(
        () => provider.stream!(messages, tools, opts),
        {
          ...policy(),
          providerName: provider.name,
          signal: opts.signal as AbortSignal | undefined,
          retryResponseBody: provider.name === "triggerfish",
        },
      );
    }
    : undefined;

  return {
    ...provider,
    forVariant: provider.forVariant && ((id) => {
      const selected = provider.forVariant?.(id);
      return selected && withRetry(selected, options);
    }),
    complete: retryComplete,
    ...(retryStream ? { stream: retryStream } : {}),
  };
}

/**
 * Retry stream setup and, for the native gateway, failures during private
 * reasoning before the first answer or complete tool request.
 */
async function* retryStreamConnection(
  factory: () => AsyncIterable<LlmStreamChunk>,
  opts: {
    readonly maxRetries: number;
    readonly baseDelayMs: number;
    readonly providerName: string;
    readonly signal?: AbortSignal;
    readonly retryResponseBody: boolean;
  },
): AsyncIterable<LlmStreamChunk> {
  for (let i = 0; i <= opts.maxRetries; i++) {
    const reasoning: LlmStreamChunk[] = [];
    let committed = false;
    try {
      for await (const chunk of factory()) {
        if (
          !committed && opts.retryResponseBody && chunk.reasoning &&
          !chunk.text && !chunk.done && !chunk.toolCalls?.length &&
          chunk.completedToolCall === undefined
        ) {
          reasoning.push(chunk);
          continue;
        }
        if (!committed) {
          committed = true;
          yield* reasoning;
        }
        yield chunk;
      }
      if (!committed) yield* reasoning;
      return;
    } catch (err) {
      const retryable = isRetryableError(err) ||
        (opts.retryResponseBody && err instanceof ProviderStreamInterrupted);
      if (
        committed || opts.signal?.aborted || !retryable || i === opts.maxRetries
      ) {
        throw err;
      }
      const delayMs = opts.baseDelayMs * Math.pow(2, i);
      if (err instanceof ProviderHttpError && !err.allowsRetryAfter(delayMs)) throw err;
      log.warn("Provider stream connection failed, retrying", {
        operation: "stream",
        provider: opts.providerName,
        attempt: i + 1,
        maxAttempts: opts.maxRetries + 1,
        delayMs,
      });
      await retrySleep(delayMs, opts.signal);
    }
  }
}

/** @deprecated Use invokeWithRetry instead */
export const executeWithRetry = invokeWithRetry;
