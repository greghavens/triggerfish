/**
 * Google Workspace OAuth2 connect/disconnect flow.
 *
 * Provides GOOGLE_SCOPES, OAUTH_SUCCESS_HTML, createOAuthCallbackServer,
 * performGoogleOAuth, runConnectGoogle, disconnectGoogle.
 * @module
 */

import { Input } from "@cliffy/prompt";
import { createKeychain } from "../../core/secrets/keychain/keychain.ts";
import type { SecretStore } from "../../core/secrets/keychain/keychain.ts";
import { createGoogleAuthManager } from "../../integrations/google/mod.ts";
import type { GoogleAuthConfig } from "../../integrations/google/mod.ts";
import { createLogger } from "../../core/logger/mod.ts";

import { printGoogleSetupInstructions } from "./google_setup_instructions.ts";
import {
  buildOAuthSuccessHtml,
  buildOAuthSuccessResponse,
  buildPlainTextResponse,
  clearTimeoutOnCodeSettled,
  createOAuthCodeDeferred,
} from "./oauth_callback.ts";

const log = createLogger("cli.connect");

/** Google OAuth2 scopes for all Workspace services. */
export const GOOGLE_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/tasks",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/spreadsheets",
];

/** HTML page shown after successful OAuth callback. */
export const OAUTH_SUCCESS_HTML = buildOAuthSuccessHtml("Google");

/** Handle a successful OAuth callback — validate CSRF state and resolve. */
function handleOAuthSuccess(
  code: string,
  state: string | null,
  expectedState: string | null,
  resolveCode: (code: string) => void,
  rejectCode: (err: Error) => void,
): Response {
  if (!state || !expectedState || state !== expectedState) {
    log.warn("Google OAuth CSRF state mismatch detected", {
      operation: "handleOAuthSuccess",
      expectedState,
      receivedState: state,
    });
    rejectCode(new Error("OAuth state mismatch — possible CSRF"));
    return buildPlainTextResponse(
      "State mismatch. Authorization rejected.",
      400,
    );
  }
  resolveCode(code);
  return buildOAuthSuccessResponse(OAUTH_SUCCESS_HTML);
}

/**
 * Build the OAuth callback HTTP request handler.
 *
 * Rejects callbacks whose `state` does not match the expected CSRF state
 * (expectedState is a getter because the consent URL — and thus the state —
 * is generated after the server binds its dynamic port). Processes exactly
 * one callback; later requests get a plain "already processed" response.
 */
export function buildOAuthRequestHandler(
  resolveCode: (code: string) => void,
  rejectCode: (err: Error) => void,
  expectedState: () => string | null,
): (req: Request) => Response {
  let settled = false;
  return (req: Request): Response => {
    if (settled) {
      return buildPlainTextResponse("Authorization already processed.");
    }
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");

    if (error) {
      settled = true;
      rejectCode(new Error(`Google returned error: ${error.slice(0, 500)}`));
      return buildPlainTextResponse(
        "Authorization failed. You can close this window.",
        400,
      );
    }
    if (!code) return buildPlainTextResponse("Waiting for OAuth callback...");
    settled = true;
    return handleOAuthSuccess(
      code,
      url.searchParams.get("state"),
      expectedState(),
      resolveCode,
      rejectCode,
    );
  };
}

/**
 * Create a temporary localhost server that captures the OAuth callback code.
 *
 * Returns the server, its port, a promise that resolves with the auth code,
 * and a setter for the expected CSRF state (call it once the consent URL has
 * been generated; callbacks arriving before that are rejected).
 */
export function createOAuthCallbackServer(): {
  server: Deno.HttpServer;
  port: number;
  codePromise: Promise<string>;
  setExpectedState: (state: string) => void;
} {
  const { codePromise, resolveCode, rejectCode } = createOAuthCodeDeferred();
  let expectedState: string | null = null;
  const handler = buildOAuthRequestHandler(
    resolveCode,
    rejectCode,
    () => expectedState,
  );
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    handler,
  );
  const addr = server.addr as Deno.NetAddr;

  const timeout = setTimeout(() => {
    rejectCode(new Error("OAuth callback timed out after 5 minutes"));
  }, 5 * 60 * 1000);
  clearTimeoutOnCodeSettled(codePromise, timeout);

  return {
    server,
    port: addr.port,
    codePromise,
    setExpectedState: (state: string) => {
      expectedState = state;
    },
  };
}

/** Prompt for Google OAuth client credentials. Returns null if cancelled. */
async function promptGoogleCredentials(): Promise<
  {
    clientId: string;
    clientSecret: string;
  } | null
> {
  const clientId = await Input.prompt({ message: "Google OAuth Client ID" });
  if (!clientId.trim()) {
    console.log("Client ID is required.");
    return null;
  }
  const clientSecret = await Input.prompt({
    message: "Google OAuth Client Secret",
  });
  if (!clientSecret.trim()) {
    console.log("Client Secret is required.");
    return null;
  }
  return { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
}

/** Wait for the OAuth callback code, racing against server shutdown. */
// deno-lint-ignore require-await
async function awaitOAuthCode(
  codePromise: Promise<string>,
  server: Deno.HttpServer,
): Promise<string> {
  return Promise.race([
    codePromise,
    server.finished.then(() => {
      throw new Error("OAuth callback server stopped unexpectedly");
    }),
  ]);
}

/**
 * Wait for the OAuth callback code; on a rejected callback (CSRF state
 * mismatch, Google error, timeout, server stop) log it, tell the user, and
 * return null so the connect flow reports failure instead of crashing.
 */
async function receiveOAuthCodeOrReport(
  codePromise: Promise<string>,
  server: Deno.HttpServer,
): Promise<string | null> {
  try {
    return await awaitOAuthCode(codePromise, server);
  } catch (err: unknown) {
    log.error("Google OAuth callback failed", {
      operation: "connectGoogle",
      err,
    });
    const message = err instanceof Error ? err.message : String(err);
    console.log(`\nGoogle connection failed: ${message}`);
    return null;
  }
}

/** Try to load stored OAuth client credentials from an existing token set. */
async function loadStoredGoogleCredentials(
  store: SecretStore,
): Promise<{ clientId: string; clientSecret: string } | null> {
  const authManager = createGoogleAuthManager(store);
  return await authManager.getStoredCredentials();
}

/**
 * Run the Google OAuth2 flow: prompt for credentials, open browser, exchange code.
 *
 * If credentials are already stored in the keychain (from a previous connect),
 * they are reused automatically. Otherwise the user is prompted.
 *
 * Shared by both `triggerfish connect google` and the dive wizard.
 *
 * @param secretStore - Where to store tokens (defaults to OS keychain)
 */
export async function initiateGoogleOAuth(
  secretStore?: SecretStore,
): Promise<boolean> {
  const store = secretStore ?? createKeychain();
  const storedCreds = await loadStoredGoogleCredentials(store);
  let creds: { clientId: string; clientSecret: string } | null;
  if (storedCreds) {
    console.log("Using existing Google credentials from keychain.");
    creds = storedCreds;
  } else {
    creds = await promptGoogleCredentials();
  }
  if (!creds) return false;
  const authManager = createGoogleAuthManager(store);
  const { server, port, codePromise, setExpectedState } =
    createOAuthCallbackServer();
  const keepAlive = setInterval(() => {}, 60_000);

  try {
    const config: GoogleAuthConfig = {
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      redirectUri: `http://127.0.0.1:${port}`,
      scopes: GOOGLE_SCOPES,
    };

    const consentResult = await authManager.getConsentUrl(config);
    if (!consentResult.ok) {
      log.error("Google consent URL generation failed", {
        operation: "connectGoogle",
        err: consentResult.error,
      });
      console.log(
        `\nFailed to generate consent URL: ${consentResult.error.message}`,
      );
      return false;
    }
    const { url: consentUrl, codeVerifier, state } = consentResult.value;
    setExpectedState(state);
    console.log("\nOpen this URL in your browser to authorize Triggerfish:\n");
    console.log(`  ${consentUrl}\n`);
    console.log("Waiting for authorization...\n");

    const code = await receiveOAuthCodeOrReport(codePromise, server);
    if (code === null) return false;
    console.log("Authorization received. Exchanging code for tokens...");
    const result = await authManager.exchangeCode(code, config, codeVerifier);

    if (result.ok) {
      console.log("\nGoogle account connected successfully.");
      console.log(
        "Your agent can now use Gmail, Calendar, Tasks, Drive, and Sheets.",
      );
      return true;
    } else {
      log.error("Google OAuth token exchange failed", {
        operation: "connectGoogle",
        err: result.error,
      });
      console.log(`\nFailed to connect: ${result.error.message}`);
      console.log(
        "Please verify your Client ID and Client Secret, then try again.",
      );
      return false;
    }
  } finally {
    clearInterval(keepAlive);
    await server.shutdown();
  }
}

/** Interactive Google OAuth2 authentication flow. */
export async function initializeGoogleAuth(): Promise<void> {
  printGoogleSetupInstructions();
  await initiateGoogleOAuth();
}

/** Remove Google OAuth tokens from the OS keychain. */
export async function disconnectGoogle(): Promise<void> {
  const secretStore = createKeychain();
  const authManager = createGoogleAuthManager(secretStore);
  const hadTokens = await authManager.hasTokens();
  await authManager.clearTokens();
  if (hadTokens) {
    console.log("Google account disconnected. Tokens removed from keychain.");
  } else {
    console.log("No Google account was connected.");
  }
}

/** @deprecated Use initiateGoogleOAuth instead */
export const performGoogleOAuth = initiateGoogleOAuth;

/** @deprecated Use initializeGoogleAuth instead */
export const runConnectGoogle = initializeGoogleAuth;
