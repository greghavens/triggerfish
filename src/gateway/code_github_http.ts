/** Conditional reads of GitHub repository and branch metadata used to authorize Code checkouts. */
export function revalidateCodeRepositoryMetadata(
  fetcher: typeof fetch,
): typeof fetch {
  // A successful conditional response is fresh evidence from GitHub under the same credential.
  // Network errors, revoked access, redirects and rate limits never serve a saved response.
  const entries = new Map<string, { etag: string; body: string }>();
  let credential: string | null = null;
  let coreLimit: { origin: string; reset: number } | undefined;
  return async (input, init) => {
    if (input instanceof Request || (init?.method ?? "GET") !== "GET") {
      return fetcher(input, init);
    }
    const url = new URL(input);
    if (
      !/\/(?:repos\/[^/]+\/[^/]+|repositories\/\d+)(?:\/branches(?:\/[^/]+)?)?$/
        .test(url.pathname) && !url.pathname.endsWith("/user/repos")
    ) {
      return fetcher(input, init);
    }
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    if (!auth) return fetcher(input, init);
    if (auth !== credential) {
      entries.clear();
      coreLimit = undefined;
      credential = auth;
    }
    if (
      coreLimit?.origin === url.origin && Date.now() < coreLimit.reset * 1000
    ) {
      return Response.json(
        { message: "GitHub REST API rate limit exceeded." },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(coreLimit.reset),
          },
        },
      );
    }
    const key = JSON.stringify([
      url.href,
      headers.get("accept"),
      headers.get("x-github-api-version"),
      init?.redirect,
    ]);
    const cached = entries.get(key);
    if (cached) headers.set("if-none-match", cached.etag);
    // A conditional response is authoritative only at the requested endpoint.
    const response = await fetcher(input, { ...init, headers, redirect: "error" });
    if (auth !== credential) return response;
    if (cached && response.status === 304 && !response.redirected) {
      return new Response(cached.body, {
        headers: { "content-type": "application/json" },
      });
    }
    if (
      (response.status === 403 || response.status === 429) &&
      response.headers.get("x-ratelimit-resource") === "core" &&
      response.headers.get("x-ratelimit-remaining") === "0"
    ) {
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      if (Number.isSafeInteger(reset) && reset > Date.now() / 1000) {
        coreLimit = { origin: url.origin, reset };
      }
    }
    // Keep a validator through transient failures. Serving its body still requires a fresh 304.
    if (response.ok || response.status === 401 || response.status === 404 ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") !== "0")) {
      entries.delete(key);
    }
    const etag = response.headers.get("etag");
    if (response.status === 200 && etag && !response.redirected) {
      const body = await response.text();
      if (auth === credential && body.length <= 256_000) {
        if (entries.size >= 128) entries.delete(entries.keys().next().value!);
        entries.set(key, { etag, body });
      }
      return new Response(body, {
        status: response.status,
        headers: response.headers,
      });
    }
    return response;
  };
}
