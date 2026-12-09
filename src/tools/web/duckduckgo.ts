/**
 * DuckDuckGo HTML search provider implementation.
 *
 * Keyless provider for Tor egress mode: queries the plain-HTML endpoint at
 * html.duckduckgo.com and parses the result links and snippets. Requests
 * tunnel through the gateway tool egress proxy (SOCKS5, remote resolution);
 * with no proxy published the provider fails closed rather than fetching
 * directly, so search traffic can never leave the host outside Tor while
 * Tor mode is active.
 *
 * @module
 */

import type { Result } from "../../core/types/classification.ts";
import { createLogger } from "../../core/logger/logger.ts";
import { createToolEgressClient } from "./egress_client.ts";
import type {
  SearchOptions,
  SearchProvider,
  SearchResult,
  SearchResultItem,
} from "./search_types.ts";

const log = createLogger("search");

/** Endpoint serving DuckDuckGo results as plain HTML. */
const DUCKDUCKGO_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";

/** Named entities DDG's HTML output relies on. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "'",
  rsquo: "'",
  ldquo: "\"",
  rdquo: "\"",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  middot: "·",
  bull: "•",
  laquo: "«",
  raquo: "»",
};

/** Decode a numeric code point, returning "" when it is out of range. */
function fromCodePointSafe(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** Decode HTML named and numeric (decimal/hex) entities. */
export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) =>
      fromCodePointSafe(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      fromCodePointSafe(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (match, name: string) =>
      NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

/** Strip any nested markup and normalize whitespace. */
export function stripTags(text: string): string {
  return decodeHtmlEntities(text.replace(/<[^>]*>/g, "")).replace(
    /\s+/g,
    " ",
  ).trim();
}

/**
 * Unwrap a DuckDuckGo result href. Result links point at the
 * `duckduckgo.com/l/?uddg=<encoded>` redirector; the target URL is the
 * uddg parameter. Direct hrefs pass through unchanged.
 */
export function decodeResultUrl(href: string): string {
  let resolved: URL;
  try {
    resolved = new URL(href, "https://duckduckgo.com");
  } catch {
    return href;
  }
  const uddg = resolved.searchParams.get("uddg");
  // searchParams.get already percent-decodes the parameter, so the target
  // URL is returned as-is; decoding again would corrupt URLs containing
  // literal '%' sequences.
  if (uddg) return uddg;
  return resolved.href;
}

/** One parsed result: title, target URL, and snippet. */
interface DuckDuckGoRawResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/**
 * Parse DDG HTML results. Title anchors (`result__a`) and snippet anchors
 * (`result__snippet`) appear in result order; snippets may carry nested
 * markup, titles may carry entities.
 */
export function parseDuckDuckGoHtml(html: string): DuckDuckGoRawResult[] {
  const titles: { url: string; title: string }[] = [];
  const anchorRe =
    /<a\b[^>]*\bclass="result__a"[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const title = stripTags(match[2]);
    if (title.length === 0) continue;
    titles.push({ url: decodeResultUrl(match[1]), title });
  }
  const snippets: string[] = [];
  const snippetRe = /<a\b[^>]*\bclass="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  while ((match = snippetRe.exec(html)) !== null) {
    snippets.push(stripTags(match[1]));
  }
  return titles.map((entry, index) => ({
    title: entry.title,
    url: entry.url,
    snippet: snippets[index] ?? "",
  }));
}

/** True when DDG answered with an anomaly/challenge page instead of results. */
export function isDuckDuckGoChallenge(html: string, status: number): boolean {
  if (status === 202 || status === 403 || status === 429) return true;
  return /anomaly|challenge-platform|captcha/i.test(html.slice(0, 4000)) &&
    !html.includes("result__a");
}

/**
 * Create a DuckDuckGo search provider for Tor egress mode.
 *
 * Every search requires the published tool egress proxy; without one the
 * search fails closed instead of fetching directly.
 */
export function createDuckDuckGoSearchProvider(): SearchProvider {
  return {
    id: "duckduckgo",
    name: "DuckDuckGo",

    async search(
      query: string,
      options?: SearchOptions,
    ): Promise<Result<SearchResult, string>> {
      if (query.trim().length === 0) {
        return { ok: false, error: "Search query cannot be empty" };
      }
      let client: Deno.HttpClient | undefined;
      try {
        client = createToolEgressClient();
      } catch {
        return { ok: false, error: "Protected search egress is unavailable." };
      }
      if (!client) {
        return {
          ok: false,
          error:
            "No egress proxy is published; DuckDuckGo search refuses to connect directly while Tor egress is active.",
        };
      }
      const url = `${DUCKDUCKGO_HTML_ENDPOINT}?q=${encodeURIComponent(query)}`;
      let status = 0;
      let html = "";
      try {
        const response = await fetch(url, {
          client,
          headers: {
            "Accept": "text/html",
            // DDG's anomaly detection aggressively challenges non-browser
            // User-Agent strings on Tor exits (202 with a challenge page);
            // a common desktop Firefox UA keeps the plain-HTML endpoint
            // answering with real results over the Tor egress.
            "User-Agent":
              "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
          },
          signal: AbortSignal.timeout(15_000),
        });
        status = response.status;
        html = await response.text().catch(() => "");
        if (!response.ok) {
          log.warn("DuckDuckGo search error", {
            operation: "duckDuckGoSearch",
            status,
          });
          return {
            ok: false,
            error:
              `DuckDuckGo search failed with status ${status}; the Tor exit circuit may be blocked — rotate the circuit and retry.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          error: `DuckDuckGo search request failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      } finally {
        // The client owns the connection pool; release it once the body is
        // read so repeated searches do not leak HTTP clients. In Deno 2.x
        // HttpClient.close() is synchronous.
        client.close();
      }
      if (isDuckDuckGoChallenge(html, status)) {
        log.warn("DuckDuckGo challenged the search", {
          operation: "duckDuckGoSearch",
        });
        return {
          ok: false,
          error:
            "DuckDuckGo answered with an anomaly challenge; rotate the Tor circuit and retry.",
        };
      }
      const parsed = parseDuckDuckGoHtml(html);
      const limit = options?.maxResults ?? parsed.length;
      const items: SearchResultItem[] = parsed.slice(0, limit).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.snippet,
      }));
      return { ok: true, value: { query, results: items } };
    },
  };
}
