import { validModelId } from "../../core/model_connection_config.ts";

const origin = "https://openrouter.ai";
const api = origin + "/api/v1";

export async function openRouterKeyIsValid(key: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(api + "/key", {
    headers: { authorization: "Bearer " + key },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  await response.body?.cancel();
  return response.ok;
}

/** List the signed-in account's advertised text models without making an inference request. */
export async function listOpenRouterSetupModels(
  key: string,
  signal: AbortSignal,
) {
  const response = await fetch(api + "/models/user", {
    headers: { authorization: "Bearer " + key },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      "OpenRouter could not list the models available to this account.",
    );
  }
  const { data } = await response.json();
  if (!Array.isArray(data)) {
    throw new Error("OpenRouter returned an invalid model catalog.");
  }
  return data.flatMap((entry) => {
    if (
      !validModelId(entry?.id) ||
      (Array.isArray(entry.architecture?.output_modalities) &&
        !entry.architecture.output_modalities.includes("text"))
    ) return [];
    return [{
      id: entry.id,
      label: validModelId(entry.name) ? entry.name : entry.id,
    }];
  }).slice(0, 1500);
}

/** Exchange a short-lived, single-use loopback authorization code for an API key. */
export async function authorizeOpenRouter(
  show: (url: string) => void,
  signal: AbortSignal,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  deadline.throwIfAborted();
  const random = () =>
    crypto.getRandomValues(new Uint8Array(32)).toBase64({
      alphabet: "base64url",
      omitPadding: true,
    });
  const verifier = random();
  const state = random();
  const challenge = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  )
    .toBase64({ alphabet: "base64url", omitPadding: true });
  const reply = Promise.withResolvers<string | undefined>();
  const cancel = () => reply.resolve(undefined);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      if (
        request.method !== "GET" ||
        url.host !== `127.0.0.1:${server.addr.port}` ||
        url.pathname !== "/openrouter/callback" ||
        url.searchParams.get("state") !== state
      ) {
        return new Response("Unknown authorization request.", { status: 404 });
      }
      const code = url.searchParams.get("code");
      reply.resolve(code && code.length <= 4096 ? code : undefined);
      return new Response("Return to Tidepool to choose your model.", {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    },
  );
  deadline.addEventListener("abort", cancel, { once: true });
  try {
    deadline.throwIfAborted();
    const callback = new URL(
      `http://127.0.0.1:${server.addr.port}/openrouter/callback`,
    );
    callback.searchParams.set("state", state);
    const login = new URL(origin + "/auth");
    login.search = new URLSearchParams({
      callback_url: callback.href,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      key_label: "Triggerfish",
    }).toString();
    show(login.href);
    const code = await reply.promise;
    deadline.throwIfAborted();
    if (!code) throw new Error("OpenRouter sign-in was declined.");
    const response = await fetch(api + "/auth/keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        code_verifier: verifier,
        code_challenge_method: "S256",
      }),
      signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("OpenRouter sign-in was rejected.");
    }
    const { key } = await response.json();
    if (!validModelId(key) || /\s/.test(key)) {
      throw new Error("OpenRouter did not return a usable API key.");
    }
    return key;
  } finally {
    deadline.removeEventListener("abort", cancel);
    await server.shutdown();
  }
}
