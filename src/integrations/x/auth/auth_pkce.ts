/**
 * PKCE utility functions for X OAuth 2.0 authentication.
 *
 * Builds the X consent URL and re-exports the shared PKCE primitives
 * (code verifier and state generation, SHA-256 code challenge
 * computation, base64url encoding) from `integrations/oauth`.
 *
 * @module
 */

import type { XAuthConfig, XAuthConsentResult } from "./types_auth.ts";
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

/** X OAuth 2.0 authorization endpoint. */
const AUTH_ENDPOINT = "https://twitter.com/i/oauth2/authorize";

/** Build the X OAuth 2.0 PKCE consent URL with code challenge. */
export async function buildConsentUrl(
  config: XAuthConfig,
): Promise<XAuthConsentResult> {
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await computeCodeChallenge(codeVerifier);
  const state = generateState();

  const params = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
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
