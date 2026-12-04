import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  chatGptAccess,
  chatGptAccountStatus,
  signInChatGpt,
  signOutChatGpt,
} from "../../src/agent/providers/chatgpt_account.ts";
import type { SecretStore } from "../../src/core/secrets/keychain/keychain.ts";

Deno.test("ChatGPT sign-in verifies loopback state, identity and scope, then refreshes and revokes", async () => {
  const originalFetch = globalThis.fetch;
  const key = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const fixture = new Map<string, string>();
  const store: SecretStore = {
    getSecret: (name) =>
      Promise.resolve({ ok: true, value: fixture.get(name) ?? "" }),
    setSecret: (name, value) => {
      fixture.set(name, value);
      return Promise.resolve({ ok: true, value: true });
    },
    deleteSecret: (name) => {
      fixture.delete(name);
      return Promise.resolve({ ok: true, value: true });
    },
    listSecrets: () =>
      Promise.resolve({ ok: true, value: [...fixture.keys()] }),
  };
  const events: string[] = [];
  let state: URLSearchParams | undefined;
  const client = "oaiapp_fixture";
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value))
      .toBase64({ alphabet: "base64url", omitPadding: true });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assertEquals(url.origin, "https://auth.openai.com");
    if (url.pathname.endsWith("jwks.json")) {
      return Response.json({
        keys: [{
          ...await crypto.subtle.exportKey("jwk", key.publicKey),
          kid: "fixture",
        }],
      });
    }
    const form = new URLSearchParams(await request.text());
    assertEquals(form.get("client_id"), client);
    if (url.pathname.endsWith("/revoke")) {
      assertEquals(form.get("token"), "fixture-rotated");
      events.push("revocation");
      return new Response();
    }
    assertEquals(form.get("resource"), "https://api.openai.com/v1");
    if (form.get("grant_type") === "refresh_token") {
      assertEquals(form.get("refresh_token"), "fixture-refresh");
      events.push("refresh");
      return Response.json({
        access_token: "fixture-access-2",
        refresh_token: "fixture-rotated",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "chatgpt.tokens.use.direct",
      });
    }
    events.push("sign-in");
    const verifier = new TextEncoder().encode(form.get("code_verifier") ?? "");
    const challenge = new Uint8Array(
      await crypto.subtle.digest("SHA-256", verifier),
    )
      .toBase64({ alphabet: "base64url", omitPadding: true });
    assert(state);
    assertEquals(challenge, state.get("code_challenge"));
    assertEquals(form.get("redirect_uri"), state.get("redirect_uri"));
    const time = Math.floor(Date.now() / 1000);
    const token = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({
      aud: client,
      iss: "https://auth.openai.com",
      sub: "fixture-account",
      iat: time,
      exp: time + 120,
      nonce: state.get("nonce"),
      email: "fixture@example.test",
    });
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key.privateKey,
      new TextEncoder().encode(token),
    );
    return Response.json({
      access_token: "fixture-access-1",
      refresh_token: "fixture-refresh",
      token_type: "Bearer",
      expires_in: 30,
      scope: "chatgpt.tokens.use.direct",
      id_token: token + "." +
        new Uint8Array(sig).toBase64({
          alphabet: "base64url",
          omitPadding: true,
        }),
    });
  };
  try {
    let callback: Promise<void> | undefined;
    const auth = await signInChatGpt(
      "fixture",
      (address) => {
        state = new URL(address).searchParams;
        assertEquals(state.get("client_id"), "dynamic_agent_client");
        const redirect = new URL(state.get("redirect_uri")!);
        redirect.searchParams.set("state", "foreign");
        callback = (async () => {
          const rejected = await originalFetch(redirect);
          assertEquals(rejected.status, 404);
          await rejected.body?.cancel();
          redirect.searchParams.set(
            "state",
            new URL(address).searchParams.get("state")!,
          );
          redirect.searchParams.set("code", "fixture-code");
          redirect.searchParams.set("client_id", client);
          const answer = await originalFetch(redirect);
          assertEquals(answer.status, 200);
          await answer.body?.cancel();
        })();
      },
      store,
      AbortSignal.timeout(8000),
    );
    await callback;
    assertEquals(auth.email, "fixture@example.test");
    assertEquals(
      (await chatGptAccountStatus("fixture", store)).connected,
      true,
    );
    assertEquals(
      await Promise.all([
        chatGptAccess("fixture", store),
        chatGptAccess("fixture", store),
      ]),
      ["fixture-access-2", "fixture-access-2"],
    );
    assertEquals(await signOutChatGpt("fixture", store), true);
    await assertRejects(
      () => chatGptAccess("fixture", store),
      Error,
      "Sign in",
    );
    assertEquals(events, ["sign-in", "refresh", "revocation"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
