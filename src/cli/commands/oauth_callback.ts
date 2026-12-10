/**
 * Shared building blocks for the CLI's temporary localhost OAuth callback
 * servers (Google, X): the success page template, the plain-text and
 * success HTML response builders, and the pending authorization-code
 * promise.
 *
 * @module
 */

/** A pending OAuth authorization code with its settle callbacks. */
export interface OAuthCodeDeferred {
  readonly codePromise: Promise<string>;
  readonly resolveCode: (code: string) => void;
  readonly rejectCode: (err: Error) => void;
}

/** Build the HTML page shown after a successful OAuth callback. */
export function buildOAuthSuccessHtml(accountName: string): string {
  return `<!DOCTYPE html>
<html><head><title>Triggerfish</title>
<style>body{font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#f5f5f5}
.card{text-align:center;padding:2rem;background:white;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,0.1)}
h1{color:#22c55e;margin-bottom:0.5rem}p{color:#666}</style></head>
<body><div class="card"><h1>Connected</h1><p>${accountName} account linked to Triggerfish.<br>You can close this window.</p></div></body></html>`;
}

/** Build a plain text response with optional HTTP status. */
export function buildPlainTextResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain" },
  });
}

/** Build the HTML response served for an accepted OAuth callback. */
export function buildOAuthSuccessResponse(successHtml: string): Response {
  return new Response(successHtml, {
    headers: { "Content-Type": "text/html" },
  });
}

/** Create the pending authorization-code promise and its settle callbacks. */
export function createOAuthCodeDeferred(): OAuthCodeDeferred {
  let resolveCode: (code: string) => void;
  let rejectCode: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  return { codePromise, resolveCode: resolveCode!, rejectCode: rejectCode! };
}

/**
 * Clear the callback timeout as soon as the code promise settles, either way.
 *
 * Deliberately `then(clear, clear)` rather than `finally(clear)`: `finally()`
 * returns a derived promise that re-rejects with the same reason, and nothing
 * awaits it, so every rejected callback (CSRF state mismatch, provider error,
 * timeout) became an unhandled rejection that killed the CLI before the
 * caller's own error handling ran. Here the clear doubles as the derived
 * promise's rejection handler. Nothing is swallowed: the rejection is still
 * delivered to the caller that awaits `codePromise` itself.
 */
export function clearTimeoutOnCodeSettled(
  codePromise: Promise<string>,
  timeout: ReturnType<typeof setTimeout>,
): void {
  const clear = (): void => clearTimeout(timeout);
  codePromise.then(clear, clear);
}
