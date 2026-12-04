import { assert, assertEquals } from "@std/assert";
import { authorizeOpenRouter } from "../../src/agent/providers/openrouter_setup.ts";

Deno.test("OpenRouter sign-in binds the callback state and exchanges its PKCE verifier", async () => {
  const original = globalThis.fetch;
  let authorization: URL | undefined;
  let callback: Promise<void> | undefined;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    assertEquals(request.url, "https://openrouter.ai/api/v1/auth/keys");
    const body = await request.json();
    assertEquals(body.code, "fixture-authorization");
    assertEquals(body.code_challenge_method, "S256");
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(body.code_verifier),
    );
    assert(authorization);
    assertEquals(
      new Uint8Array(digest).toBase64({
        alphabet: "base64url",
        omitPadding: true,
      }),
      authorization.searchParams.get("code_challenge"),
    );
    return Response.json({ key: "fixture-openrouter-key" });
  };
  try {
    const result = await authorizeOpenRouter((url) => {
      const auth = new URL(url);
      authorization = auth;
      const target = new URL(auth.searchParams.get("callback_url")!);
      assertEquals(target.hostname, "127.0.0.1");
      assertEquals(
        auth.searchParams.get("state"),
        target.searchParams.get("state"),
      );
      callback = (async () => {
        const rejected = new URL(target);
        rejected.searchParams.set("state", "unrelated");
        const invalid = await original(rejected);
        assertEquals(invalid.status, 404);
        await invalid.body?.cancel();
        target.searchParams.set("code", "fixture-authorization");
        const accepted = await original(target);
        assertEquals(accepted.status, 200);
        await accepted.body?.cancel();
      })();
    }, AbortSignal.timeout(5000));
    await callback;
    assertEquals(result, "fixture-openrouter-key");
  } finally {
    globalThis.fetch = original;
  }
});
