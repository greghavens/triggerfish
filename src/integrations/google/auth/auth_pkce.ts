/**
 * PKCE utility functions for Google OAuth2 authentication.
 *
 * Builds the Google consent URL and re-exports the shared PKCE primitives
 * (code verifier and state generation, SHA-256 code challenge
 * computation, base64url encoding) from `integrations/oauth`. Mirrors the
 * X OAuth 2.0 PKCE flow.
 *
 * @module
 */

import type {
  GoogleAuthConfig,
  GoogleAuthConsentResult,
} from "./types_auth.ts";
import {
  base64UrlEncode,
  computeCodeChallenge,
  generateCodeVerifier,
  generateState,
} from "../../oauth/mod.ts";

export {
  base64UrlEncode,
  computeCodeChallenge,
  generateCodeVerifier,
  generateState,
};

/** Google OAuth2 authorization endpoint. */
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";

/** Build the Google OAuth2 consent URL with CSRF state and PKCE challenge. */
export async function buildConsentUrl(
  config: GoogleAuthConfig,
): Promise<GoogleAuthConsentResult> {
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await computeCodeChallenge(codeVerifier);
  const state = generateState();

  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: config.scopes.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  return {
    ok: true,
    value: {
      url: `${AUTH_ENDPOINT}?${params.toString()}`,
      codeVerifier,
      state,
    },
  };
}
