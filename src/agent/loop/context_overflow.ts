/**
 * Explicit provider context-overflow recognition.
 *
 * Matches only errors in which the provider says outright that the prompt
 * does not fit the model's context window. Upstream calls this the
 * `context-overflow` kind. Rate limits, transient availability failures,
 * payload-size (bytes) rejections and anything ambiguous are left alone:
 * they must keep their existing retry or failure handling.
 *
 * @module
 */

import {
  isRetryableError,
  isTransientModelAvailabilityError,
} from "../providers/retry.ts";

/**
 * Content-free marker for an explicit context-overflow rejection of an
 * eligible protected (Code worker) provider call.
 *
 * It carries no provider message, code, cause or request data, and its
 * message is the same generic text protected calls already report, so an
 * escaped sentinel reveals nothing more than the existing failure would.
 */
export class ProtectedContextOverflow extends Error {
  override readonly name = "ProtectedContextOverflow";
  constructor() {
    super("The protected model call failed");
  }
}

/** Whether `error` is the internal protected context-overflow sentinel. */
export function isProtectedContextOverflow(
  error: unknown,
): error is ProtectedContextOverflow {
  return error instanceof ProtectedContextOverflow;
}

/** Machine-readable codes providers attach to context-window rejections. */
const OVERFLOW_CODES: ReadonlySet<string> = new Set([
  "context_length_exceeded",
  "context_window_exceeded",
]);

/** Provider wording for a prompt that exceeds the model's context window. */
const OVERFLOW_MESSAGES: readonly RegExp[] = [
  /\bcontext_length_exceeded\b/i,
  /\bcontext_window_exceeded\b/i,
  // Anthropic: "prompt is too long: 210000 tokens > 200000 maximum"
  /\bprompt is too long\b/i,
  // OpenAI-compatible / vLLM: "This model's maximum context length is 8192 tokens"
  /\bmaximum context length is \d+/i,
  // Google: "The input token count (N) exceeds the maximum number of tokens allowed (M)"
  /\binput token count\b.*\bexceeds the maximum number of tokens\b/i,
  // Bedrock: "Input is too long for requested model"
  /\binput is too long for (?:the )?requested model\b/i,
  // llama.cpp / LM Studio: "the request exceeds the available context size"
  /\brequest exceeds the available context size\b/i,
  // Mistral: "... too large for model with 32768 maximum context length"
  /\btoo large for model with \d+ maximum context length\b/i,
  /\bexceeds? (?:the )?(?:model'?s? )?(?:maximum )?context (?:window|length)\b/i,
];

function numberField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== "object" || !(key in value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "number" ? field : undefined;
}

/** Codes from the error and the nested `error` bodies SDKs commonly attach. */
function errorCodes(error: Error): string[] {
  const codes: string[] = [];
  let node: unknown = error;
  for (let depth = 0; depth < 3 && node && typeof node === "object"; depth++) {
    const record = node as Record<string, unknown>;
    for (const key of ["code", "type"]) {
      if (typeof record[key] === "string") codes.push(record[key] as string);
    }
    node = record.error;
  }
  return codes;
}

/**
 * Whether `error` is a provider's explicit statement that the request is
 * longer than the model's context window.
 */
export function isContextOverflowError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  if (isRetryableError(error) || isTransientModelAvailabilityError(error)) {
    return false;
  }
  // A structured status other than 400 is some other failure: 413 is bytes,
  // not tokens, and 429 "too many tokens" is a rate limit.
  const status = numberField(error, "status") ??
    numberField(error, "statusCode");
  if (status !== undefined && status !== 400) return false;
  // "X request failed (429): ..." style status prefixes used by local providers.
  const embedded = /\b(?:failed|error) \((\d{3})\)/i.exec(error.message)?.[1];
  if (embedded !== undefined && embedded !== "400") return false;
  if (errorCodes(error).some((code) => OVERFLOW_CODES.has(code))) return true;
  return OVERFLOW_MESSAGES.some((pattern) => pattern.test(error.message));
}
