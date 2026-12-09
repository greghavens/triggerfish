/**
 * DuckDuckGo search provider tests.
 *
 * Covers the HTML parser (titles, uddg redirector decoding, entities,
 * challenge detection) and the provider's fail-closed contract: with no
 * published egress proxy the search must refuse to connect directly.
 */
import { assertEquals } from "@std/assert";
import {
  createDuckDuckGoSearchProvider,
  decodeHtmlEntities,
  decodeResultUrl,
  isDuckDuckGoChallenge,
  parseDuckDuckGoHtml,
  stripTags,
} from "../../../src/tools/web/duckduckgo.ts";
import { setToolEgressProxyUrl } from "../../../src/core/security/tool_egress_proxy.ts";

// ─── Entity decoding / tag stripping ────────────────────────────────────────

Deno.test("decodeHtmlEntities: decodes the common DDG entities", () => {
  assertEquals(
    decodeHtmlEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &nbsp;"),
    "a & b <c> \"d\" 'e'  ",
  );
});

Deno.test("stripTags: removes nested markup and normalizes whitespace", () => {
  assertEquals(
    stripTags("Hello <b>bold</b>   world\n  <i>italic</i>"),
    "Hello bold world italic",
  );
});

// ─── Redirector (uddg) decoding ─────────────────────────────────────────────

Deno.test("decodeResultUrl: unwraps a uddg redirector to the target URL", () => {
  assertEquals(
    decodeResultUrl(
      "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.torproject.org%2Fdocs%2F&rut=abc123",
    ),
    "https://www.torproject.org/docs/",
  );
});

Deno.test("decodeResultUrl: does not double-decode percent sequences", () => {
  // uddg carries %2520 (encoded space); a single decode yields %20, which
  // must survive. A second decodeURIComponent would corrupt it to a space.
  assertEquals(
    decodeResultUrl(
      "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fq%2520x",
    ),
    "https://example.com/q%20x",
  );
});

Deno.test("decodeResultUrl: passes direct hrefs through unchanged", () => {
  assertEquals(
    decodeResultUrl("https://example.com/direct"),
    "https://example.com/direct",
  );
});

Deno.test("decodeResultUrl: handles protocol-relative redirector hrefs", () => {
  assertEquals(
    decodeResultUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F"),
    "https://example.com/",
  );
});

// ─── Result parsing ─────────────────────────────────────────────────────────

const SAMPLE_RESULTS = `
<div class="result results_links web-result">
  <a rel="nofollow" class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.torproject.org%2Fdocs%2Ffaq.onion&rut=a1">
    Tor Project &mdash; .onion FAQ
  </a>
  <a class="result__snippet" href="...">
    The Tor Browser can reach <b>.onion</b> sites &amp; hidden services.
  </a>
</div>
<div class="result results_links web-result">
  <a rel="nofollow" class="result__a" href="https://example.com/second">Second Result</a>
  <a class="result__snippet" href="...">A plain snippet.</a>
</div>`;

Deno.test("parseDuckDuckGoHtml: extracts titles, decoded URLs, and snippets", () => {
  const parsed = parseDuckDuckGoHtml(SAMPLE_RESULTS);
  assertEquals(parsed.length, 2);
  assertEquals(
    parsed[0].title,
    "Tor Project — .onion FAQ",
  );
  assertEquals(parsed[0].url, "https://www.torproject.org/docs/faq.onion");
  assertEquals(
    parsed[0].snippet,
    "The Tor Browser can reach .onion sites & hidden services.",
  );
  assertEquals(parsed[1].title, "Second Result");
  assertEquals(parsed[1].url, "https://example.com/second");
  assertEquals(parsed[1].snippet, "A plain snippet.");
});

Deno.test("parseDuckDuckGoHtml: empty markup yields no results", () => {
  assertEquals(parseDuckDuckGoHtml("<html><body></body></html>"), []);
});

// ─── Challenge detection ────────────────────────────────────────────────────

Deno.test("isDuckDuckGoChallenge: flags anomaly status codes", () => {
  assertEquals(isDuckDuckGoChallenge("", 202), true);
  assertEquals(isDuckDuckGoChallenge("", 403), true);
  assertEquals(isDuckDuckGoChallenge("", 429), true);
});

Deno.test("isDuckDuckGoChallenge: flags captcha/anomaly pages without results", () => {
  assertEquals(
    isDuckDuckGoChallenge(
      "<html>anomaly-modal challenge-platform captcha</html>",
      200,
    ),
    true,
  );
});

Deno.test("isDuckDuckGoChallenge: real results are not a challenge", () => {
  assertEquals(
    isDuckDuckGoChallenge(SAMPLE_RESULTS, 200),
    false,
  );
});

// ─── Provider fail-closed contract ──────────────────────────────────────────

Deno.test("DuckDuckGo provider: has correct id and name", () => {
  const provider = createDuckDuckGoSearchProvider();
  assertEquals(provider.id, "duckduckgo");
  assertEquals(provider.name, "DuckDuckGo");
});

Deno.test("DuckDuckGo provider: empty query returns error", async () => {
  const provider = createDuckDuckGoSearchProvider();
  const result = await provider.search("   ");
  assertEquals(result.ok, false);
});

Deno.test("DuckDuckGo provider: fails closed with no published egress proxy", async () => {
  setToolEgressProxyUrl(undefined);
  const provider = createDuckDuckGoSearchProvider();
  const result = await provider.search("tor");
  assertEquals(result.ok, false);
  if (!result.ok) {
    // Must refuse to connect directly rather than leak outside Tor.
    assertEquals(result.error.includes("directly"), true);
  }
});

Deno.test("DuckDuckGo provider: reports unavailable required egress before fetching", async () => {
  setToolEgressProxyUrl(undefined, true);
  try {
    const result = await createDuckDuckGoSearchProvider().search("private query");
    assertEquals(result, { ok: false, error: "Protected search egress is unavailable." });
  } finally {
    setToolEgressProxyUrl(undefined);
  }
});

Deno.test("DuckDuckGo provider: parses results through the egress proxy", async () => {
  setToolEgressProxyUrl("socks5h://127.0.0.2:9050");
  const originalFetch = globalThis.fetch;
  let sawClient = false;
  globalThis.fetch = ((
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    sawClient = Boolean((init as { client?: unknown })?.client);
    return Promise.resolve(
      new Response(SAMPLE_RESULTS, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
  }) as typeof fetch;
  try {
    const provider = createDuckDuckGoSearchProvider();
    const result = await provider.search("tor", { maxResults: 5 });
    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.value.results.length, 2);
      assertEquals(result.value.results[0].url, "https://www.torproject.org/docs/faq.onion");
    }
    assertEquals(sawClient, true);
  } finally {
    globalThis.fetch = originalFetch;
    setToolEgressProxyUrl(undefined);
  }
});

Deno.test("DuckDuckGo provider: non-200 status returns a rotate hint", async () => {
  setToolEgressProxyUrl("socks5h://127.0.0.2:9050");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(new Response("blocked", { status: 503 }))) as unknown as
    typeof fetch;
  try {
    const provider = createDuckDuckGoSearchProvider();
    const result = await provider.search("tor");
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertEquals(result.error.includes("503"), true);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setToolEgressProxyUrl(undefined);
  }
});

Deno.test("DuckDuckGo provider: challenge page returns a rotate hint", async () => {
  setToolEgressProxyUrl("socks5h://127.0.0.2:9050");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("<html>anomaly challenge-platform</html>", { status: 200 }),
    )) as typeof fetch;
  try {
    const provider = createDuckDuckGoSearchProvider();
    const result = await provider.search("tor");
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertEquals(result.error.toLowerCase().includes("rotate"), true);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setToolEgressProxyUrl(undefined);
  }
});
