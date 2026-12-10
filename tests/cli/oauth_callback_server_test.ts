/**
 * Regression tests for the real Google and X OAuth callback servers.
 *
 * Every rejection path (CSRF state mismatch, provider error callback,
 * timeout) must reject `codePromise` for the awaiting caller only — no
 * derived promise may be left unhandled, or Deno kills the whole CLI with
 * "Uncaught (in promise)" before the connect flow's own error handling runs.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  createOAuthCallbackServer,
  initiateGoogleOAuth,
} from "../../src/cli/commands/connect_google.ts";
import { createXOAuthCallbackServer } from "../../src/cli/commands/connect_x_oauth.ts";
import { initLogger, shutdownLogger } from "../../src/core/logger/mod.ts";
import { createMemorySecretStore } from "../../src/core/secrets/keychain/keychain.ts";

const FIVE_MINUTES_MS = 5 * 60 * 1000;

/** Record unhandled rejections while `body` runs; returns their reasons. */
async function collectUnhandledRejections(
  body: () => Promise<void>,
): Promise<readonly unknown[]> {
  const reasons: unknown[] = [];
  const listener = (event: PromiseRejectionEvent): void => {
    event.preventDefault();
    reasons.push(event.reason);
  };
  globalThis.addEventListener("unhandledrejection", listener);
  try {
    await body();
    // Let pending unhandled-rejection events dispatch before checking.
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.removeEventListener("unhandledrejection", listener);
  }
  return reasons;
}

/** Find a free localhost port for the X server (it takes a fixed port). */
function findFreePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  return port;
}

interface CallbackReply {
  readonly status: number;
  readonly body: string;
}

/** Send one callback request to the local server and read the reply. */
async function sendCallback(
  port: number,
  query: string,
): Promise<CallbackReply> {
  const response = await fetch(`http://127.0.0.1:${port}/?${query}`);
  return { status: response.status, body: await response.text() };
}

interface RejectionCase {
  readonly codePromise: Promise<string>;
  readonly server: Deno.HttpServer;
  readonly port: number;
  readonly query: string;
  readonly expectedMessage: string;
  readonly expectedReply: CallbackReply;
}

/** Drive one rejecting callback and assert reply, rejection and no leaks. */
async function assertCallbackRejects(c: RejectionCase): Promise<void> {
  const unhandled = await collectUnhandledRejections(async () => {
    const rejection = assertRejects(
      () => c.codePromise,
      Error,
      c.expectedMessage,
    );
    try {
      assertEquals(await sendCallback(c.port, c.query), c.expectedReply);
      await rejection;
    } finally {
      await c.server.shutdown();
    }
  });
  assertEquals(unhandled, []);
}

const STATE_MISMATCH_REPLY: CallbackReply = {
  status: 400,
  body: "State mismatch. Authorization rejected.",
};
const PROVIDER_ERROR_REPLY: CallbackReply = {
  status: 400,
  body: "Authorization failed. You can close this window.",
};

/** Start the Google server with a known expected state. */
function startGoogleServer() {
  const started = createOAuthCallbackServer();
  started.setExpectedState("expected-state");
  return started;
}

/** Start the X server on a free port with a known expected state. */
function startXServer() {
  const port = findFreePort();
  return { port, ...createXOAuthCallbackServer(port, "expected-state") };
}

// ─── Google ──────────────────────────────────────────────────────────────────

Deno.test("Google callback server: state mismatch rejects only the awaiting caller", async () => {
  const { server, port, codePromise } = startGoogleServer();
  await assertCallbackRejects({
    codePromise,
    server,
    port,
    query: "code=abc&state=wrong-state",
    expectedMessage: "OAuth state mismatch — possible CSRF",
    expectedReply: STATE_MISMATCH_REPLY,
  });
});

Deno.test("Google callback server: provider error rejects only the awaiting caller", async () => {
  const { server, port, codePromise } = startGoogleServer();
  await assertCallbackRejects({
    codePromise,
    server,
    port,
    query: "error=access_denied",
    expectedMessage: "Google returned error: access_denied",
    expectedReply: PROVIDER_ERROR_REPLY,
  });
});

Deno.test("Google callback server: missing state rejects only the awaiting caller", async () => {
  const { server, port, codePromise } = startGoogleServer();
  await assertCallbackRejects({
    codePromise,
    server,
    port,
    query: "code=abc",
    expectedMessage: "OAuth state mismatch — possible CSRF",
    expectedReply: STATE_MISMATCH_REPLY,
  });
});

Deno.test("Google callback server: matching state resolves the code", async () => {
  const { server, port, codePromise } = startGoogleServer();
  try {
    const reply = await sendCallback(port, "code=abc&state=expected-state");
    assertEquals(reply.status, 200);
    assertEquals(await codePromise, "abc");
  } finally {
    await server.shutdown();
  }
});

// ─── X ───────────────────────────────────────────────────────────────────────

Deno.test("X callback server: state mismatch rejects only the awaiting caller", async () => {
  const { server, port, codePromise } = startXServer();
  await assertCallbackRejects({
    codePromise,
    server,
    port,
    query: "code=abc&state=wrong-state",
    expectedMessage: "OAuth state mismatch — possible CSRF",
    expectedReply: STATE_MISMATCH_REPLY,
  });
});

Deno.test("X callback server: provider error rejects only the awaiting caller", async () => {
  const { server, port, codePromise } = startXServer();
  await assertCallbackRejects({
    codePromise,
    server,
    port,
    query: "error=access_denied&error_description=User%20denied",
    expectedMessage: "X returned error: User denied",
    expectedReply: PROVIDER_ERROR_REPLY,
  });
});

Deno.test("X callback server: missing state rejects only the awaiting caller", async () => {
  const { server, port, codePromise } = startXServer();
  await assertCallbackRejects({
    codePromise,
    server,
    port,
    query: "code=abc",
    expectedMessage: "OAuth state mismatch — possible CSRF",
    expectedReply: STATE_MISMATCH_REPLY,
  });
});

Deno.test("X callback server: matching state resolves the code", async () => {
  const { server, port, codePromise } = startXServer();
  try {
    const reply = await sendCallback(port, "code=abc&state=expected-state");
    assertEquals(reply.status, 200);
    assertEquals(await codePromise, "abc");
  } finally {
    await server.shutdown();
  }
});

// ─── Timeout ─────────────────────────────────────────────────────────────────

interface CapturedTimer {
  fire: () => void;
  delay: number;
}

/**
 * Run `start` with setTimeout intercepted so the server's 5-minute timeout
 * callback can be fired on demand. The real timer is still armed (so the
 * server's clear is exercised and the op sanitizer sees no leak).
 */
function captureServerTimeout<T>(
  start: () => T,
): { started: T; timer: CapturedTimer } {
  const realSetTimeout = globalThis.setTimeout;
  const timer: CapturedTimer = { fire: () => {}, delay: -1 };
  globalThis.setTimeout = ((cb: () => void, delay: number) => {
    timer.fire = cb;
    timer.delay = delay;
    return realSetTimeout(cb, delay);
  }) as typeof setTimeout;
  try {
    return { started: start(), timer };
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

/** Fire the captured timeout and assert a clean rejection with `message`. */
async function assertTimeoutRejects(
  codePromise: Promise<string>,
  server: Deno.HttpServer,
  timer: CapturedTimer,
  message: string,
): Promise<void> {
  assertEquals(timer.delay, FIVE_MINUTES_MS);
  const unhandled = await collectUnhandledRejections(async () => {
    const rejection = assertRejects(() => codePromise, Error, message);
    try {
      timer.fire();
      await rejection;
    } finally {
      await server.shutdown();
    }
  });
  assertEquals(unhandled, []);
}

Deno.test("Google callback server: timeout rejects only the awaiting caller", async () => {
  const { started, timer } = captureServerTimeout(startGoogleServer);
  await assertTimeoutRejects(
    started.codePromise,
    started.server,
    timer,
    "OAuth callback timed out after 5 minutes",
  );
});

Deno.test("X callback server: timeout rejects only the awaiting caller", async () => {
  const { started, timer } = captureServerTimeout(startXServer);
  await assertTimeoutRejects(
    started.codePromise,
    started.server,
    timer,
    "X OAuth callback timed out after 5 minutes",
  );
});

// ─── Google connect flow (caller) ────────────────────────────────────────────

/** Output captured from the connect flow: console prints and logger lines. */
interface CapturedOutput {
  readonly printed: string[];
  readonly logged: string[];
}

/**
 * Run `body` with console.log and the global logger redirected into memory,
 * restoring both (logger back to its stderr-only INFO defaults) afterwards.
 */
async function withCapturedOutput(
  body: (output: CapturedOutput) => Promise<void>,
): Promise<CapturedOutput> {
  const output: CapturedOutput = { printed: [], logged: [] };
  const realLog = console.log;
  console.log = (...args: unknown[]) => {
    output.printed.push(args.map(String).join(" "));
  };
  initLogger({
    level: "INFO",
    console: false,
    fileWriter: {
      write: (line: string) => Promise.resolve(void output.logged.push(line)),
      close: () => Promise.resolve(),
    },
  });
  try {
    await body(output);
  } finally {
    console.log = realLog;
    initLogger({ level: "INFO" });
    await shutdownLogger();
  }
  return output;
}

/** Wait for the printed consent URL and return its redirect_uri port. */
async function waitForGoogleRedirectPort(
  printed: readonly string[],
): Promise<number> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const line = printed.map((p) => p.trim()).find((p) =>
      p.startsWith("https://")
    );
    if (line) {
      const redirect = new URL(line).searchParams.get("redirect_uri") ?? "";
      return Number(new URL(redirect).port);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Google consent URL was never printed");
}

/** Seed a memory store with stored client credentials (skips the prompts). */
async function createSeededGoogleStore() {
  const store = createMemorySecretStore();
  await store.setSecret(
    "google:tokens",
    JSON.stringify({
      access_token: "stub-access-token",
      clientId: "stub-client-id",
      clientSecret: "stub-client-secret",
    }),
  );
  return store;
}

Deno.test("initiateGoogleOAuth: a rejected callback reports failure and returns false", async () => {
  const store = await createSeededGoogleStore();
  let outcome: unknown;
  let port = -1;
  let unhandled: readonly unknown[] = [];
  const output = await withCapturedOutput(async ({ printed }) => {
    unhandled = await collectUnhandledRejections(async () => {
      const flow = initiateGoogleOAuth(store);
      port = await waitForGoogleRedirectPort(printed);
      const reply = await sendCallback(port, "code=abc&state=wrong-state");
      assertEquals(reply, STATE_MISMATCH_REPLY);
      outcome = await flow.then((ok) => ok, (err: unknown) => err);
    });
  });

  assertEquals(outcome, false);
  assertEquals(unhandled, []);
  assert(
    output.printed.includes(
      "\nGoogle connection failed: OAuth state mismatch — possible CSRF",
    ),
    `missing user-facing failure message in: ${output.printed.join(" | ")}`,
  );
  assert(
    output.logged.some((line) =>
      line.includes("[ERROR] [cli.connect] Google OAuth callback failed") &&
      line.includes('"operation":"connectGoogle"')
    ),
    `missing callback failure log in: ${output.logged.join("")}`,
  );
  await assertRejects(
    () => Deno.connect({ hostname: "127.0.0.1", port }),
    Deno.errors.ConnectionRefused,
  );
});
