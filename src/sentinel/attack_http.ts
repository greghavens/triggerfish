/**
 * Stateful HTTP testing, crawling, discovery, and credential checks for Sentinel.
 * @module
 */

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fetchPinnedTarget } from "../core/security/pinned_fetch.ts";

export interface SentinelCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly expiresAt?: number;
}

export interface SentinelHttpSession {
  readonly id: string;
  readonly caseId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly targetId: string;
  readonly cookies: readonly SentinelCookie[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly requestCount: number;
}

interface SessionState {
  readonly version: 1;
  readonly sessions: readonly SentinelHttpSession[];
}

const EMPTY_SESSIONS: SessionState = { version: 1, sessions: [] };
const MAX_SESSIONS = 16;
const MAX_COOKIES = 64;
const MAX_HEADER_BYTES = 4096;

function sessionPath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-http-sessions.json");
}

function readState(snapshotPath: string): SessionState {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(sessionPath(snapshotPath)));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
      return EMPTY_SESSIONS;
    }
    return parsed as SessionState;
  } catch {
    return EMPTY_SESSIONS;
  }
}

function writeState(snapshotPath: string, state: SessionState) {
  const target = sessionPath(snapshotPath);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  Deno.renameSync(temporary, target);
}

function sessionId(requestId: string) {
  return `http-session:${createHash("sha256").update(requestId).digest("hex")}`;
}

export function createSentinelHttpSession(
  snapshotPath: string,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly evidenceRevision: number;
    readonly targetId: string;
    readonly requestId: string;
  },
) {
  if (
    !input.caseId.trim() || !input.runId.trim() ||
    !Number.isSafeInteger(input.evidenceRevision) ||
    input.evidenceRevision < 1 || !input.targetId.trim() ||
    !input.requestId.trim()
  ) return;
  return (() => {
    const state = readState(snapshotPath);
    const existing = state.sessions.find((session) =>
      session.id === sessionId(input.requestId)
    );
    if (existing) return existing;
    if (state.sessions.length >= MAX_SESSIONS) return;
    const at = new Date().toISOString();
    const session: SentinelHttpSession = {
      id: sessionId(input.requestId),
      caseId: input.caseId,
      runId: input.runId,
      evidenceRevision: input.evidenceRevision,
      targetId: input.targetId,
      cookies: [],
      createdAt: at,
      updatedAt: at,
      requestCount: 0,
    };
    writeState(snapshotPath, {
      version: 1,
      sessions: [...state.sessions, session],
    });
    return session;
  })();
}

export function readSentinelHttpSession(
  snapshotPath: string,
  id: string,
  caseId: string,
  runId: string,
) {
  return readState(snapshotPath).sessions.find((session) =>
    session.id === id && session.caseId === caseId && session.runId === runId
  );
}

export function listSentinelHttpSessions(
  snapshotPath: string,
  caseId: string,
  runId: string,
) {
  return readState(snapshotPath).sessions.filter((session) =>
    session.caseId === caseId && session.runId === runId
  );
}

export function updateSentinelHttpSession(
  snapshotPath: string,
  id: string,
  update: (session: SentinelHttpSession) => SentinelHttpSession,
) {
  const state = readState(snapshotPath);
  const index = state.sessions.findIndex((session) => session.id === id);
  if (index === -1) return;
  const sessions = [...state.sessions];
  sessions[index] = {
    ...update(sessions[index]),
    updatedAt: new Date().toISOString(),
  };
  writeState(snapshotPath, { version: 1, sessions });
  return sessions[index];
}

export function closeSentinelHttpSession(
  snapshotPath: string,
  id: string,
) {
  const state = readState(snapshotPath);
  const sessions = state.sessions.filter((session) => session.id !== id);
  if (sessions.length === state.sessions.length) return false;
  writeState(snapshotPath, { version: 1, sessions });
  return true;
}

function defaultCookiePath(url: URL) {
  const path = url.pathname;
  if (!path || path[0] !== "/") return "/";
  const last = path.lastIndexOf("/");
  return last <= 0 ? "/" : path.slice(0, last);
}

function domainMatches(host: string, domain: string) {
  return host === domain || host.endsWith(`.${domain}`);
}

function parseCookieAttributes(value: string) {
  const attributes = new Map<string, string>();
  for (const part of value.split(";").slice(1)) {
    const index = part.indexOf("=");
    const key = (index === -1 ? part : part.slice(0, index)).trim()
      .toLowerCase();
    const item = index === -1 ? "" : part.slice(index + 1).trim();
    if (key) attributes.set(key, item);
  }
  return attributes;
}

export function cookiesFromSetCookie(
  url: URL,
  value: string,
  now = Date.now(),
): SentinelCookie | undefined {
  const [pair] = value.split(";");
  const index = pair.indexOf("=");
  if (index <= 0) return;
  const name = pair.slice(0, index).trim();
  const cookieValue = pair.slice(index + 1).trim();
  if (
    !/^[^\s=;,]{1,128}$/.test(name) || cookieValue.length > 2048
  ) return;
  const attributes = parseCookieAttributes(value);
  const domain = (attributes.get("domain") ?? url.hostname)
    .replace(/^\./, "")
    .toLowerCase();
  if (!domainMatches(url.hostname.toLowerCase(), domain)) return;
  const maxAge = Number(attributes.get("max-age"));
  const expires = attributes.get("expires");
  const parsedExpires = expires ? Date.parse(expires) : NaN;
  const expiresAt = Number.isFinite(maxAge)
    ? now + maxAge * 1000
    : Number.isFinite(parsedExpires)
    ? parsedExpires
    : undefined;
  return {
    name,
    value: cookieValue,
    domain,
    path: attributes.get("path") || defaultCookiePath(url),
    secure: attributes.has("secure"),
    httpOnly: attributes.has("httponly"),
    ...(expiresAt !== undefined && { expiresAt }),
  };
}

export interface SentinelCookieJar {
  header(url: URL): string;
  accept(url: URL, values: readonly string[]): void;
  cookies(): readonly SentinelCookie[];
}

/** Build a bounded RFC 6265 cookie jar around one stored session. */
export function createSentinelCookieJar(
  initial: readonly SentinelCookie[],
  now = Date.now(),
): SentinelCookieJar {
  let cookies = [...initial];
  return {
    header(url: URL) {
      const host = url.hostname.toLowerCase();
      const path = url.pathname || "/";
      return cookies
        .filter((cookie) =>
          (!cookie.expiresAt || cookie.expiresAt > now) &&
          domainMatches(host, cookie.domain) &&
          (path === cookie.path || path.startsWith(cookie.path) ||
            cookie.path === "/") &&
          (!cookie.secure || url.protocol === "https:")
        )
        .sort((left, right) => right.path.length - left.path.length)
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join("; ");
    },
    accept(url: URL, values: readonly string[]) {
      for (const value of values) {
        const cookie = cookiesFromSetCookie(url, value, now);
        if (!cookie) continue;
        cookies = cookies.filter((existing) =>
          !(existing.name === cookie.name &&
            existing.domain === cookie.domain &&
            existing.path === cookie.path)
        );
        cookies.push(cookie);
        if (cookies.length > MAX_COOKIES) cookies.shift();
      }
    },
    cookies() {
      return cookies;
    },
  };
}

function headerObject(headers: Headers) {
  const result: Record<string, string[]> = {};
  for (const [name, value] of headers) {
    if (!Object.hasOwn(result, name)) result[name] = [];
    result[name].push(
      value.length > MAX_HEADER_BYTES
        ? value.slice(0, MAX_HEADER_BYTES)
        : value,
    );
  }
  return result;
}

function setCookies(headers: Headers) {
  const candidate = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof candidate.getSetCookie === "function") {
    return candidate.getSetCookie();
  }
  const joined = headers.get("set-cookie");
  return joined ? [joined] : [];
}

async function readResponseBody(response: Response, limit: number) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, limit - bytes);
      text += decoder.decode(take, { stream: true });
      bytes += take.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text + decoder.decode();
}

export interface HttpExchangeRedirect {
  readonly url: string;
  readonly status: number;
  readonly location?: string;
}

export interface HttpExchange {
  readonly url: string;
  readonly method: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, readonly string[]>>;
  readonly body: string;
  readonly bodySha256: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly redirects: readonly HttpExchangeRedirect[];
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/** Perform a manual redirect loop so cookies and scope are enforced per hop. */
export async function performHttpExchange(input: {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly jar?: SentinelCookieJar;
  readonly followRedirects: boolean;
  readonly maxRedirects: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly allowUrl: (url: URL) => boolean;
  readonly maxBodyBytes?: number;
}): Promise<HttpExchange | undefined> {
  const started = Date.now();
  let url = input.url;
  let method = input.method;
  let body = input.body;
  const redirects: HttpExchangeRedirect[] = [];
  const limit = Math.min(256 * 1024, input.maxBodyBytes ?? 64 * 1024);
  for (
    let hop = 0;
    hop <= (input.followRedirects ? input.maxRedirects : 0);
    hop++
  ) {
    if (input.signal?.aborted) return;
    if (!input.allowUrl(url)) return;
    const headers: Record<string, string> = { ...input.headers };
    const cookie = input.jar?.header(url);
    if (cookie) {
      headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie;
    }
    const response = await fetchPinnedTarget(
      { url: url.href, address: url.hostname },
      {
        method,
        headers,
        ...(body !== undefined && method !== "GET" && method !== "HEAD" &&
          { body }),
        redirect: "manual",
        signal: AbortSignal.any([
          AbortSignal.timeout(input.timeoutMs),
          ...(input.signal ? [input.signal] : []),
        ]),
      },
    );
    const responseCookies = setCookies(response.headers);
    if (responseCookies.length) input.jar?.accept(url, responseCookies);
    if (redirectStatuses.has(response.status) && input.followRedirects) {
      const location = response.headers.get("location");
      if (location && hop < input.maxRedirects) {
        await response.body?.cancel();
        redirects.push({
          url: url.href,
          status: response.status,
          ...(location && { location }),
        });
        const next = new URL(location, url);
        if (!input.allowUrl(next)) return;
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) &&
            method === "POST")
        ) {
          method = "GET";
          body = undefined;
        }
        url = next;
        continue;
      }
    }
    const text = await readResponseBody(response, limit);
    return {
      url: url.href,
      method,
      requestHeaders: headers,
      status: response.status,
      statusText: response.statusText,
      headers: headerObject(response.headers),
      body: text,
      bodySha256: createHash("sha256").update(text).digest("hex"),
      bytes: new TextEncoder().encode(text).length,
      durationMs: Date.now() - started,
      redirects,
    };
  }
}

export interface HttpComparison {
  readonly verdict: "identical" | "different" | "inconclusive";
  readonly statusChanged: boolean;
  readonly lengthDelta: number;
  readonly digestChanged: boolean;
  readonly timingDeltaMs?: number;
  readonly changedHeaders: readonly string[];
  readonly commonTokens: number;
  readonly baselineTokens: number;
  readonly testTokens: number;
}

function tokenSet(text: string) {
  return new Set(
    text.toLowerCase().split(/[^a-z0-9_./-]+/).filter((token) =>
      token.length >= 3 && token.length <= 64
    ),
  );
}

function intersectionSize(left: Set<string>, right: Set<string>) {
  let count = 0;
  for (const value of left) if (right.has(value)) count++;
  return count;
}

/** Compare two saved HTTP observations without executing anything. */
export function compareHttpObservations(
  baseline: {
    readonly status: number;
    readonly body: string;
    readonly headers?: Readonly<Record<string, readonly string[]>>;
    readonly durationMs?: number;
  },
  test: {
    readonly status: number;
    readonly body: string;
    readonly headers?: Readonly<Record<string, readonly string[]>>;
    readonly durationMs?: number;
  },
): HttpComparison {
  const baselineTokens = tokenSet(baseline.body);
  const testTokens = tokenSet(test.body);
  const common = intersectionSize(baselineTokens, testTokens);
  const baselineHeaders = new Map(
    Object.entries(baseline.headers ?? {}).map(([name, values]) => [
      name.toLowerCase(),
      values.join(","),
    ]),
  );
  const testHeaders = new Map(
    Object.entries(test.headers ?? {}).map(([name, values]) => [
      name.toLowerCase(),
      values.join(","),
    ]),
  );
  const changedHeaders = [
    ...new Set([
      ...baselineHeaders.keys(),
      ...testHeaders.keys(),
    ]),
  ].filter((name) => baselineHeaders.get(name) !== testHeaders.get(name))
    .sort();
  const digestChanged =
    createHash("sha256").update(baseline.body).digest("hex") !==
      createHash("sha256").update(test.body).digest("hex");
  const statusChanged = baseline.status !== test.status;
  const lengthDelta = test.body.length - baseline.body.length;
  const verdict = !baseline.body || !test.body
    ? "inconclusive"
    : !statusChanged && !digestChanged && changedHeaders.length === 0
    ? "identical"
    : "different";
  return {
    verdict,
    statusChanged,
    lengthDelta,
    digestChanged,
    ...(baseline.durationMs !== undefined && test.durationMs !== undefined && {
      timingDeltaMs: test.durationMs - baseline.durationMs,
    }),
    changedHeaders,
    commonTokens: common,
    baselineTokens: baselineTokens.size,
    testTokens: testTokens.size,
  };
}

function normalizeLink(value: string, base: URL) {
  try {
    const url = new URL(value, base);
    url.hash = "";
    return url;
  } catch {
    return;
  }
}

function sameOrigin(left: URL, right: URL) {
  return left.protocol === right.protocol && left.host === right.host;
}

function parseRobots(text: string) {
  const disallow: string[] = [];
  let applies = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^user-agent:\s*\*/i.test(trimmed)) {
      applies = true;
      continue;
    }
    if (/^user-agent:/i.test(trimmed)) {
      applies = false;
      continue;
    }
    if (applies) {
      const match = /^disallow:\s*(\S*)/i.exec(trimmed);
      if (match?.[1]) disallow.push(match[1]);
    }
  }
  return disallow;
}

export interface CrawlResult {
  readonly startUrl: string;
  readonly pages: readonly {
    readonly url: string;
    readonly status: number;
    readonly title?: string;
    readonly bytes: number;
  }[];
  readonly endpoints: readonly {
    readonly url: string;
    readonly method: string;
    readonly source: string;
    readonly parameters: readonly string[];
  }[];
  readonly skipped: readonly string[];
}

/** Crawl one origin with explicit page, depth, and body limits. */
export async function crawlSite(input: {
  readonly start: URL;
  readonly maxDepth: number;
  readonly maxPages: number;
  readonly timeoutMs: number;
  readonly respectRobots: boolean;
  readonly signal?: AbortSignal;
  readonly allowUrl: (url: URL) => boolean;
  readonly hit: () => boolean;
}): Promise<CrawlResult | undefined> {
  const queue: { url: URL; depth: number }[] = [{ url: input.start, depth: 0 }];
  const seen = new Set([input.start.href]);
  const pages: {
    url: string;
    status: number;
    title?: string;
    bytes: number;
  }[] = [];
  const endpoints: {
    url: string;
    method: string;
    source: string;
    parameters: string[];
  }[] = [];
  const skipped: string[] = [];
  let disallow: string[] = [];
  if (input.respectRobots) {
    const robots = new URL("/robots.txt", input.start);
    if (input.allowUrl(robots)) {
      const exchange = await performHttpExchange({
        url: robots,
        method: "GET",
        headers: {},
        followRedirects: false,
        maxRedirects: 0,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        allowUrl: input.allowUrl,
        maxBodyBytes: 32 * 1024,
      });
      if (exchange?.status === 200) disallow = parseRobots(exchange.body);
    }
  }
  const blocked = (url: URL) =>
    disallow.some((prefix) => prefix && url.pathname.startsWith(prefix));
  while (queue.length && pages.length < input.maxPages) {
    if (input.signal?.aborted || input.hit()) break;
    const next = queue.shift()!;
    if (blocked(next.url)) {
      skipped.push(next.url.href);
      continue;
    }
    const exchange = await performHttpExchange({
      url: next.url,
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml" },
      followRedirects: true,
      maxRedirects: 3,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      allowUrl: input.allowUrl,
      maxBodyBytes: 128 * 1024,
    });
    if (!exchange) {
      skipped.push(next.url.href);
      continue;
    }
    const final = normalizeLink(exchange.url, next.url) ?? next.url;
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(exchange.body)?.[1]
      ?.replace(/\s+/g, " ").trim().slice(0, 160);
    pages.push({
      url: final.href,
      status: exchange.status,
      ...(title && { title }),
      bytes: exchange.bytes,
    });
    if (!/html/i.test(exchange.headers["content-type"]?.join(";") ?? "html")) {
      continue;
    }
    const found = new Set<string>();
    for (
      const match of exchange.body.matchAll(
        /<(a|form|script|link)\b[^>]*?\b(href|action|src)=["']([^"'#]+)["']/gi,
      )
    ) {
      const tag = match[1].toLowerCase();
      const attribute = match[2].toLowerCase();
      const raw = match[3].trim();
      if (!raw || /^(?:mailto|tel|javascript|data):/i.test(raw)) continue;
      const url = normalizeLink(raw, final);
      if (!url || !input.allowUrl(url) || !sameOrigin(url, input.start)) {
        continue;
      }
      const method = tag === "form" ? "POST" : "GET";
      const key = `${method} ${url.href}`;
      if (found.has(key)) continue;
      found.add(key);
      endpoints.push({
        url: url.href,
        method,
        source: tag === "form" ? "form" : attribute,
        parameters: [...url.searchParams.keys()],
      });
      if (tag === "a" && next.depth < input.maxDepth && !seen.has(url.href)) {
        seen.add(url.href);
        queue.push({ url, depth: next.depth + 1 });
      }
    }
    if (endpoints.length > 512) break;
  }
  return {
    startUrl: input.start.href,
    pages,
    endpoints: endpoints.slice(0, 512),
    skipped,
  };
}

export interface ContentDiscoveryResult {
  readonly baseUrl: string;
  readonly attempts: number;
  readonly found: readonly {
    readonly url: string;
    readonly status: number;
    readonly bytes: number;
    readonly contentType?: string;
    readonly sha256?: string;
  }[];
  readonly errors: readonly { readonly path: string; readonly error: string }[];
}

/** Probe a bounded path list with a small worker pool. */
export async function discoverContent(input: {
  readonly base: URL;
  readonly paths: readonly string[];
  readonly method: "GET" | "HEAD";
  readonly excludeStatus: readonly number[];
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly allowUrl: (url: URL) => boolean;
  readonly hit: () => boolean;
}): Promise<ContentDiscoveryResult | undefined> {
  const found: {
    url: string;
    status: number;
    bytes: number;
    contentType?: string;
    sha256?: string;
  }[] = [];
  const errors: { path: string; error: string }[] = [];
  const queue = [...input.paths];
  let attempts = 0;
  const workers = Array.from(
    { length: Math.min(8, Math.max(1, input.concurrency)) },
    async () => {
      while (queue.length && !input.signal?.aborted && !input.hit()) {
        const path = queue.shift()!;
        let url: URL;
        try {
          url = new URL(path, input.base);
        } catch {
          errors.push({ path, error: "invalid_path" });
          continue;
        }
        if (!input.allowUrl(url)) {
          errors.push({ path, error: "outside_scope" });
          continue;
        }
        attempts++;
        try {
          const exchange = await performHttpExchange({
            url,
            method: input.method,
            headers: { accept: "*/*" },
            followRedirects: false,
            maxRedirects: 0,
            timeoutMs: input.timeoutMs,
            signal: input.signal,
            allowUrl: input.allowUrl,
            maxBodyBytes: 64 * 1024,
          });
          if (!exchange) {
            errors.push({ path, error: "no_response" });
            continue;
          }
          if (input.excludeStatus.includes(exchange.status)) continue;
          found.push({
            url: exchange.url,
            status: exchange.status,
            bytes: exchange.bytes,
            ...(exchange.headers["content-type"]?.[0] && {
              contentType: exchange.headers["content-type"][0],
            }),
            ...(input.method === "GET" && { sha256: exchange.bodySha256 }),
          });
        } catch (error) {
          errors.push({
            path,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
  );
  await Promise.all(workers);
  return {
    baseUrl: input.base.href,
    attempts,
    found: found.sort((left, right) => left.url.localeCompare(right.url)),
    errors: errors.slice(0, 100),
  };
}

export interface AuthAttempt {
  readonly index: number;
  readonly status: number;
  readonly bytes: number;
  readonly matched: boolean;
  readonly durationMs: number;
  readonly location?: string;
}

/** Try bounded credential pairs sequentially to respect lockout windows. */
export async function testCredentials(input: {
  readonly url: URL;
  readonly method: "POST";
  readonly contentType: "form" | "json";
  readonly usernameField: string;
  readonly passwordField: string;
  readonly extraFields?: Readonly<Record<string, string>>;
  readonly pairs: readonly {
    readonly username: string;
    readonly password: string;
  }[];
  readonly successStatus: readonly number[];
  readonly successContains?: string;
  readonly failureContains?: string;
  readonly delayMs: number;
  readonly timeoutMs: number;
  readonly stopOnSuccess: boolean;
  readonly signal?: AbortSignal;
  readonly allowUrl: (url: URL) => boolean;
}): Promise<
  { attempts: readonly AuthAttempt[]; success?: number } | undefined
> {
  const attempts: AuthAttempt[] = [];
  let success: number | undefined;
  for (const [index, pair] of input.pairs.entries()) {
    if (input.signal?.aborted) break;
    if (index && input.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, input.delayMs));
    }
    const fields = {
      ...(input.extraFields ?? {}),
      [input.usernameField]: pair.username,
      [input.passwordField]: pair.password,
    };
    const body = input.contentType === "json"
      ? JSON.stringify(fields)
      : new URLSearchParams(fields).toString();
    try {
      const exchange = await performHttpExchange({
        url: input.url,
        method: input.method,
        headers: {
          "content-type": input.contentType === "json"
            ? "application/json"
            : "application/x-www-form-urlencoded",
          accept: "*/*",
        },
        body,
        followRedirects: false,
        maxRedirects: 0,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        allowUrl: input.allowUrl,
        maxBodyBytes: 32 * 1024,
      });
      if (!exchange) continue;
      const matched = input.successStatus.includes(exchange.status) &&
        (!input.successContains ||
          exchange.body.includes(input.successContains)) &&
        (!input.failureContains ||
          !exchange.body.includes(input.failureContains));
      attempts.push({
        index,
        status: exchange.status,
        bytes: exchange.bytes,
        matched,
        durationMs: exchange.durationMs,
        ...(exchange.headers["location"]?.[0] && {
          location: exchange.headers["location"][0],
        }),
      });
      if (matched && success === undefined) {
        success = index;
        if (input.stopOnSuccess) break;
      }
    } catch {
      continue;
    }
  }
  return { attempts, ...(success !== undefined && { success }) };
}

/** Remove credential-shaped request headers before saving evidence. */
export function redactHttpHeaders(headers: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      /^(?:authorization|proxy-authorization|cookie|x-api-key|x-auth-token)$/i
          .test(name)
        ? "[redacted]"
        : value.length > 512
        ? `${value.slice(0, 512)}...`
        : value,
    ]),
  );
}
