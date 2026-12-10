/**
 * Handles ChatGPT account sign-in, access tokens, and connection status.
 *
 * @module
 */

import {
  createKeychain,
  type SecretStore,
} from "../../core/secrets/keychain/keychain.ts";

const issuer = "https://auth.openai.com";
export const chatGptAPI = "https://api.openai.com/v1";
const planScope = "chatgpt.tokens.use.direct";
const scope = "openid profile email offline_access resource.invoke " +
  planScope;
const tasks = new Map<string, Promise<unknown>>();

interface Account {
  readonly client: string;
  readonly subject: string;
  readonly email?: string;
  readonly access?: string;
  readonly refresh?: string;
  readonly expires?: number;
  readonly renewAfter?: number;
}

function accountKey(provider: string) {
  return `provider:${provider}:chatgpt-account`;
}

async function readAccount(
  store: SecretStore,
  provider: string,
): Promise<Account | undefined> {
  const current = await store.getSecret(accountKey(provider));
  if (!current.ok || !current.value) return;
  const value = JSON.parse(current.value) as Account;
  if (
    typeof value.client !== "string" ||
    !/^oaiapp_[a-zA-Z0-9_-]{1,200}$/.test(value.client) ||
    typeof value.subject !== "string" || !value.subject
  ) throw new Error("Invalid stored account.");
  return value;
}

async function storeValue(store: SecretStore, key: string, value: string) {
  if (!(await store.setSecret(key, value)).ok) {
    throw new Error("Account storage unavailable.");
  }
}

async function serialize<T>(
  provider: string,
  fn: () => Promise<T>,
): Promise<T> {
  const next = (tasks.get(provider) ?? Promise.resolve()).catch(() => undefined)
    .then(fn);
  tasks.set(provider, next);
  try {
    return await next;
  } finally {
    if (tasks.get(provider) === next) tasks.delete(provider);
  }
}

async function authFetch(
  path: string,
  signal: AbortSignal | undefined,
  params?: Record<string, string>,
) {
  const timeout = AbortSignal.timeout(12_000);
  return await fetch(issuer + path, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(params && { method: "POST", body: new URLSearchParams(params) }),
    headers: { accept: "application/json" },
  });
}

async function exchange(params: Record<string, string>, signal?: AbortSignal) {
  const response = await authFetch("/api/accounts/oauth/token", signal, {
    ...params,
    resource: chatGptAPI,
  });
  if (!response.ok) {
    throw new Error("ChatGPT authorization was declined or expired.");
  }
  return await response.json() as Record<string, unknown>;
}

function booleanScope(result: Record<string, unknown>, existing = false) {
  return typeof result.scope === "string"
    ? result.scope.split(/\s+/).includes(planScope)
    : existing;
}

function credentials(result: Record<string, unknown>, old?: Account) {
  if (
    !booleanScope(result, !!old?.access) ||
    typeof result.access_token !== "string" || !result.access_token ||
    result.access_token.length > 16_384 ||
    typeof result.token_type !== "string" ||
    result.token_type.toLowerCase() !== "bearer" ||
    typeof result.expires_in !== "number" ||
    !Number.isFinite(result.expires_in) || result.expires_in <= 0
  ) {
    throw new Error("ChatGPT plan access was not granted.");
  }
  return {
    access: result.access_token,
    refresh: typeof result.refresh_token === "string" &&
        result.refresh_token.length <= 16_384
      ? result.refresh_token
      : old?.refresh,
    expires: Date.now() + Math.min(result.expires_in, 3600) * 1000,
    renewAfter: typeof result.earliest_refresh_at === "number"
      ? result.earliest_refresh_at * 1000
      : 0,
  };
}

async function verifyIdentity(
  value: unknown,
  client: string,
  nonce: string,
  signal: AbortSignal,
) {
  if (
    typeof value !== "string" || value.length > 16_384 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new Error("ChatGPT identity was not returned.");
  }
  const [header, payload, sig] = value.split(".");
  const decode = (part: string) =>
    JSON.parse(
      new TextDecoder().decode(
        Uint8Array.fromBase64(part, { alphabet: "base64url" }),
      ),
    );
  const head = decode(header);
  if (head.alg !== "RS256" || typeof head.kid !== "string") {
    throw new Error("Invalid identity signature.");
  }
  const response = await authFetch("/.well-known/jwks.json", signal);
  if (!response.ok) throw new Error("Could not verify the account identity.");
  const set = await response.json() as {
    keys: (JsonWebKey & { kid: string })[];
  };
  const jwk = set.keys.find((key) =>
    key.kid === head.kid && key.kty === "RSA" &&
    (key.use === undefined || key.use === "sig") &&
    (key.alg === undefined || key.alg === "RS256")
  );
  if (!jwk) throw new Error("Unknown identity key.");
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  if (
    !await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      Uint8Array.fromBase64(sig, { alphabet: "base64url" }),
      new TextEncoder().encode(header + "." + payload),
    )
  ) {
    throw new Error("Invalid identity signature.");
  }
  const claims = decode(payload);
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.iss !== issuer || claims.nonce !== nonce ||
    !(claims.aud === client ||
      (Array.isArray(claims.aud) && claims.aud.includes(client) &&
        (claims.aud.length === 1 || claims.azp === client))) ||
    (claims.azp !== undefined && claims.azp !== client) ||
    !Number.isFinite(claims.exp) || claims.exp <= now ||
    !Number.isFinite(claims.iat) || claims.iat > now + 60 ||
    (claims.nbf !== undefined &&
      (!Number.isFinite(claims.nbf) || claims.nbf > now + 60)) ||
    typeof claims.sub !== "string" || !claims.sub
  ) throw new Error("ChatGPT identity did not match the request.");
  return {
    subject: claims.sub as string,
    email: typeof claims.email === "string" ? claims.email : undefined,
  };
}

function randomToken() {
  return crypto.getRandomValues(new Uint8Array(32)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

/** Authorize a local installation through a transient loopback callback and PKCE. */
export function signInChatGpt(
  provider: string,
  openURL: (url: string) => void,
  store: SecretStore,
  signal: AbortSignal,
) {
  return serialize(provider, async () => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
    timeout.throwIfAborted();
    const previous = await readAccount(store, provider);
    const savedHost = await store.getSecret("provider:chatgpt:host");
    const host = savedHost.ok && savedHost.value
      ? savedHost.value
      : `urn:uuid:${crypto.randomUUID()}`;
    if (!savedHost.ok || !savedHost.value) {
      await storeValue(store, "provider:chatgpt:host", host);
    }
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const challenge = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    )
      .toBase64({ alphabet: "base64url", omitPadding: true });
    const resolved = Promise.withResolvers<URLSearchParams | undefined>();
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => {
        const url = new URL(request.url);
        if (
          request.method !== "GET" || url.pathname !== "/auth/callback" ||
          url.host !== `127.0.0.1:${server.addr.port}` ||
          url.searchParams.get("state") !== state
        ) {
          return new Response("Unknown authorization request.", {
            status: 404,
          });
        }
        resolved.resolve(url.searchParams);
        return new Response(
          "Return to Triggerfish to see the sign-in result.",
          {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
            },
          },
        );
      },
    );
    const cancel = () => resolved.resolve(undefined);
    timeout.addEventListener("abort", cancel, { once: true });
    const redirect = `http://127.0.0.1:${server.addr.port}/auth/callback`;
    const auth = new URL(issuer + "/api/accounts/authorize");
    auth.search = new URLSearchParams({
      client_id: previous?.client ?? "dynamic_agent_client",
      ...(!previous && { agent_name_hint: "Triggerfish" }),
      ext_agent_host_id: host,
      redirect_uri: redirect,
      response_type: "code",
      state,
      nonce,
      scope,
      resource: chatGptAPI,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    try {
      timeout.throwIfAborted();
      openURL(auth.href);
      const callback = await resolved.promise;
      timeout.throwIfAborted();
      const code = callback?.get("code");
      const issued = callback?.get("client_id");
      const client = previous?.client ?? issued;
      if (
        callback?.has("error") || !code || code.length > 4096 ||
        !client || !/^oaiapp_[a-zA-Z0-9_-]{1,200}$/.test(client) ||
        (issued && previous && issued !== previous.client)
      ) throw new Error("ChatGPT sign-in could not be completed.");
      const data = await exchange({
        grant_type: "authorization_code",
        client_id: client,
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
      }, timeout);
      const identity = await verifyIdentity(
        data.id_token,
        client,
        nonce,
        timeout,
      );
      if (previous && identity.subject !== previous.subject) {
        throw new Error("Choose the registered ChatGPT account.");
      }
      const account = { client, ...identity, ...credentials(data) };
      timeout.throwIfAborted();
      await storeValue(store, accountKey(provider), JSON.stringify(account));
      return { email: identity.email };
    } finally {
      timeout.removeEventListener("abort", cancel);
      await server.shutdown();
    }
  });
}

export async function chatGptAccess(
  provider: string,
  store: SecretStore = createKeychain(),
) {
  return await serialize(provider, async () => {
    const account = await readAccount(store, provider);
    if (!account?.access || !account.expires) {
      throw new Error("Sign in with ChatGPT first.");
    }
    if (
      Date.now() < account.expires &&
      (Date.now() + 60_000 < account.expires ||
        (account.renewAfter ?? 0) > Date.now())
    ) return account.access;
    if (!account.refresh) throw new Error("The ChatGPT session expired.");
    const data = await exchange({
      grant_type: "refresh_token",
      client_id: account.client,
      refresh_token: account.refresh,
    });
    const updated = { ...account, ...credentials(data, account) };
    await storeValue(store, accountKey(provider), JSON.stringify(updated));
    return updated.access;
  });
}

export async function chatGptAccountStatus(
  provider: string,
  store: SecretStore,
) {
  const account = await readAccount(store, provider);
  return {
    connected: !!account?.access,
    email: account?.access ? account.email : undefined,
  };
}

export function signOutChatGpt(provider: string, store: SecretStore) {
  return serialize(provider, async () => {
    const account = await readAccount(store, provider);
    if (!account) return true;
    let revoked = !account.refresh;
    if (account.refresh) {
      try {
        const response = await authFetch(
          "/api/accounts/oauth/revoke",
          undefined,
          {
            client_id: account.client,
            token: account.refresh,
            token_type_hint: "refresh_token",
          },
        );
        revoked = response.ok;
        await response.body?.cancel();
      } catch {
        // Clearing local credentials still disables this connection.
      }
    }
    await storeValue(
      store,
      accountKey(provider),
      JSON.stringify({
        client: account.client,
        subject: account.subject,
        email: account.email,
      }),
    );
    return revoked;
  });
}
