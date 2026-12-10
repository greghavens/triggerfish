/**
 * Manages provider device authorization grants and OAuth access.
 *
 * @module
 */

import type { ProviderOAuthConfig } from "../../core/model_connection_config.ts";
import {
  createKeychain,
  type SecretStore,
} from "../../core/secrets/keychain/keychain.ts";
import { retrySleep } from "./retry.ts";
import { createHash } from "node:crypto";

interface Tokens {
  readonly access: string;
  readonly refresh?: string;
  readonly expiresAt: number;
}

interface DeviceGrant {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly waitMs: number;
  readonly expiresAt: number;
}

const refreshes = new Map<string, Promise<Tokens>>();

export function providerOAuthSecretName(provider: string, oauth: ProviderOAuthConfig) {
  const binding = createHash("sha256").update(JSON.stringify([
    oauth.deviceUrl,
    oauth.tokenUrl,
    oauth.clientId,
    oauth.audience,
    oauth.resource,
    oauth.scope,
  ])).digest("hex");
  return `provider:${provider}:oauth:${binding}`;
}

function expires(seconds: unknown, fallback: number) {
  return Date.now() + 1000 * (typeof seconds === "number" &&
          Number.isFinite(seconds) && seconds > 0
        ? Math.min(seconds, 31_536_000)
        : fallback);
}

async function exchange(
  endpoint: string,
  oauth: ProviderOAuthConfig,
  fields: Record<string, string>,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(15_000);
  const body = new URLSearchParams({
    client_id: oauth.clientId,
    ...(oauth.resource && { resource: oauth.resource }),
    ...(oauth.clientSecret && { client_secret: oauth.clientSecret }),
    ...fields,
  });
  const response = await fetch(endpoint, {
    method: "POST",
    body,
    headers: { accept: "application/json" },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  return {
    ok: response.ok,
    data: await response.json() as Record<string, unknown>,
  };
}

function token(data: Record<string, unknown>, old?: Tokens): Tokens {
  if (
    typeof data.access_token !== "string" || !data.access_token ||
    data.access_token.length > 32_768 ||
    (data.token_type &&
      (typeof data.token_type !== "string" ||
        data.token_type.toLowerCase() !== "bearer"))
  ) {
    throw new Error("The authorization server returned an invalid credential.");
  }
  return {
    access: data.access_token,
    refresh: typeof data.refresh_token === "string"
      ? data.refresh_token
      : old?.refresh,
    expiresAt: expires(
      data.expires_in,
      typeof data.refresh_token === "string" || old?.refresh
        ? 3600
        : 31_536_000,
    ),
  };
}

async function save(store: SecretStore, binding: string, next: Tokens) {
  if (!(await store.setSecret(binding, JSON.stringify(next))).ok) {
    throw new Error("The account credential could not be stored.");
  }
}

export async function beginDeviceGrant(
  oauth: ProviderOAuthConfig,
  signal?: AbortSignal,
): Promise<DeviceGrant> {
  const { ok, data } = await exchange(
    oauth.deviceUrl,
    oauth,
    oauth.scope ? { scope: oauth.scope } : {},
    signal,
  );
  const address = typeof data.verification_uri === "string"
    ? URL.parse(data.verification_uri)
    : null;
  if (
    !ok || !address || address.protocol !== "https:" || address.username ||
    address.password ||
    typeof data.user_code !== "string" ||
    !/^[A-Za-z0-9\- ]{1,64}$/.test(data.user_code) ||
    typeof data.device_code !== "string" || !data.device_code ||
    data.device_code.length > 4096
  ) {
    throw new Error("Could not begin account authorization.");
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: address.href,
    waitMs: typeof data.interval === "number" && Number.isFinite(data.interval)
      ? Math.max(1, Math.min(30, data.interval)) * 1000
      : 5000,
    expiresAt: Math.min(
      expires(data.expires_in, 600),
      Date.now() + 15 * 60_000,
    ),
  };
}

export async function finishDeviceGrant(
  provider: string,
  oauth: ProviderOAuthConfig,
  grant: DeviceGrant,
  store: SecretStore,
  signal: AbortSignal,
) {
  let delay = grant.waitMs;
  while (Date.now() + delay < grant.expiresAt) {
    await retrySleep(delay, signal);
    const { ok, data } = await exchange(oauth.tokenUrl, oauth, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: grant.deviceCode,
    }, signal);
    if (ok && typeof data.access_token === "string") {
      signal.throwIfAborted();
      await save(store, providerOAuthSecretName(provider, oauth), token(data));
      return;
    }
    if (data.error === "slow_down") delay += 5000;
    else if (data.error !== "authorization_pending") {
      throw new Error("Account authorization failed.");
    }
  }
  throw new Error("Account authorization expired.");
}

export async function providerOAuthAccess(
  provider: string,
  oauth: ProviderOAuthConfig,
  store: SecretStore = createKeychain(),
): Promise<string> {
  const binding = providerOAuthSecretName(provider, oauth);
  const read = await store.getSecret(binding);
  const current = read.ok ? JSON.parse(read.value) as Tokens : undefined;
  if (!current?.access || !Number.isFinite(current.expiresAt)) {
    throw new Error("Sign in to the provider.");
  }
  if (Date.now() + 60_000 < current.expiresAt) return current.access;
  const existing = refreshes.get(binding);
  if (existing) return (await existing).access;
  if (!current.refresh) throw new Error("The account credential expired.");
  const refresh = (async () => {
    const { ok, data } = await exchange(oauth.tokenUrl, oauth, {
      grant_type: "refresh_token",
      refresh_token: current.refresh!,
    });
    if (!ok) throw new Error("The account credential could not be refreshed.");
    const updated = token(data, current);
    // A later interactive sign-in or disconnect takes precedence over this refresh.
    const latest = await store.getSecret(binding);
    if (!latest.ok || latest.value !== (read.ok && read.value)) {
      throw new Error("Authorization changed during refresh.");
    }
    await save(store, binding, updated);
    return updated;
  })();
  refreshes.set(binding, refresh);
  try {
    return (await refresh).access;
  } finally {
    refreshes.delete(binding);
  }
}

export async function forgetProviderOAuth(
  provider: string,
  oauth: ProviderOAuthConfig,
  store: SecretStore,
) {
  const binding = providerOAuthSecretName(provider, oauth);
  const pending = refreshes.get(binding);
  if (pending) await pending.catch(() => undefined);
  return await store.deleteSecret(binding);
}
