/** A gateway request whose provider has supplied a retry time. */
class CodeRetryError extends Error {
  constructor(message: string, readonly retryAt: number) {
    super(message);
  }
}

export function codeRequestError(event: { message?: unknown; retryAt?: unknown }, fallback: string): Error {
  const message = typeof event.message === "string" ? event.message : fallback;
  return typeof event.retryAt === "number" && Number.isSafeInteger(event.retryAt) && event.retryAt > 0
    ? new CodeRetryError(message, event.retryAt)
    : Error(message);
}

export function codeRetryAt(error: unknown) {
  return error instanceof CodeRetryError ? error.retryAt : undefined;
}
