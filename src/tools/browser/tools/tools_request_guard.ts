/**
 * Browser request guard — per-request SSRF and domain policy enforcement.
 *
 * Installs CDP request interception on a page so that every request the
 * browser issues — main frame, subframes, subresources, and each redirect
 * hop — is re-validated against the SSRF denylist and the domain policy
 * at request time. Requests that fail validation are aborted. The manager
 * additionally forces traffic through a policy proxy that pins the TCP
 * connection to a checked address, closing the independent-resolution gap.
 *
 * WebSocket handshakes are not surfaced by puppeteer request interception;
 * the manager policy proxy mediates their connections as well.
 *
 * @module
 */

import {
  type Frame,
  type HTTPRequest,
  type Page,
  type Target,
} from "puppeteer-core";
import { frameClient } from "./page_interactions.ts";
import type { Result } from "../../../core/types/classification.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { isPrivateIp } from "../../web/domains.ts";
import type { DomainPolicy } from "../domains.ts";
import type { DnsChecker } from "./tools_types.ts";

const log = createLogger("browser-tools");

/** Schemes that perform no network egress and are always safe to continue. */
const NO_EGRESS_SCHEMES: readonly string[] = ["about:", "data:", "blob:"];
const MAX_RETAINED_ORIGINS = 256;

/** Options for installing the browser request guard. */
export interface BrowserRequestGuardOptions {
  /** DNS resolver + SSRF checker (defaults to resolveAndCheck upstream). */
  readonly dnsCheck: DnsChecker;
  /** Domain security policy re-evaluated for every request. */
  readonly domainPolicy: DomainPolicy;
  readonly resourceSources?: ReturnType<typeof createBrowserResourceSources>;
  readonly assetFailure?: (
    request: HTTPRequest,
  ) => {
    status: number | null;
    body?: string;
    contentType?: string;
  } | undefined;
}

type Sources = { readonly origins: Set<string>; overflow: boolean };
interface PageProvenance {
  documents: WeakMap<Frame, Map<string, Sources>>;
  contributors: Map<string, Sources>;
  uncertainVisualSource: boolean;
  visualTargetCurrent: () => boolean;
}
const recordedPages = new WeakMap<Page, PageProvenance>();

function provenanceFor(page: Page): PageProvenance {
  const existing = recordedPages.get(page);
  if (existing) return existing;
  const history: PageProvenance = {
    visualTargetCurrent: () => false,
    documents: new WeakMap(),
    contributors: new Map(),
    // Without the initial navigation and cached responses, single-origin pixel
    // provenance is unknowable. Fresh managed browser tabs start at about:blank.
    uncertainVisualSource: page.url?.() !== "about:blank" ||
      !!page.target?.().opener?.() || (page.workers?.().length ?? 0) > 0,
  };
  recordedPages.set(page, history);
  const unknownContributor = () => {
    history.uncertainVisualSource = true;
  };
  if (!history.uncertainVisualSource) {
    try {
      // Pin the first primary target *before* this page's first navigation.
      // A new wrapper must never certify a prerendered target's missing past.
      const initial = frameClient(page.mainFrame());
      let ready = false;
      const sameTarget = () => {
        try {
          if (
            !initial.detached && !page.isClosed() &&
            frameClient(page.mainFrame()) === initial
          ) return true;
        } catch { /* A closed or replaced target cannot authorize pixels. */ }
        unknownContributor();
        return false;
      };
      history.visualTargetCurrent = () => ready && sameTarget();
      initial.on("Inspector.detached", unknownContributor);
      initial.on("Network.webSocketCreated", ({ url }) => {
        const http = url.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
        const main = page.url();
        if (
          !URL.canParse(http) || !URL.canParse(main) ||
          new URL(http).origin !== new URL(main).origin
        ) unknownContributor();
      });
      page.on("framenavigated", () => {
        if (!ready || !sameTarget()) unknownContributor();
      });
      void initial.send("Network.enable").then(() => {
        ready = true;
      }, unknownContributor);
    } catch {
      unknownContributor();
    }
  }
  // Worker fetches can reach a second origin and return same-origin pixels.
  // A page-level request ledger cannot reconstruct that provenance afterwards.
  const browserContext = page.browserContext?.();
  const observeWorker = (target: Target) => {
    if (
      target.opener?.() === page.target?.() ||
      target.type() === "service_worker" || target.type() === "shared_worker"
    ) history.uncertainVisualSource = true;
  };
  browserContext?.targets().forEach(observeWorker);
  browserContext?.on("targetcreated", observeWorker);
  browserContext?.on("targetchanged", observeWorker);
  page.on("workercreated", unknownContributor);
  // A popup can keep its opener reference and post data from another origin.
  page.on("popup", unknownContributor);
  page.on("close", () => {
    browserContext?.off("targetcreated", observeWorker);
    browserContext?.off("targetchanged", observeWorker);
  });
  return history;
}

/** Retain origin observations across wrappers. Each wrapper applies its current policy on reads. */
export function createBrowserResourceSources(page: Page, policy: DomainPolicy) {
  const history = provenanceFor(page);
  const { documents, contributors: consoleContributors } = history;
  const exhausted: Sources = { origins: new Set(), overflow: true };
  function entryFor(byOrigin: Map<string, Sources>, raw: string): Sources {
    const owner = URL.canParse(raw) ? new URL(raw).origin : "";
    let entry = byOrigin.get(owner);
    if (!entry) {
      if (byOrigin.size >= MAX_RETAINED_ORIGINS) return exhausted;
      entry = { origins: new Set(), overflow: false };
      byOrigin.set(owner, entry);
    }
    return entry;
  }
  function sources(frame: Frame, ownerUrl: string): Sources {
    let byOrigin = documents.get(frame);
    if (!byOrigin) {
      byOrigin = new Map();
      documents.set(frame, byOrigin);
    }
    return entryFor(byOrigin, ownerUrl);
  }
  function recordOrigin(entry: Sources, origin: string) {
    if (entry.overflow || entry.origins.has(origin)) return;
    if (entry.origins.size >= MAX_RETAINED_ORIGINS) entry.overflow = true;
    else entry.origins.add(origin);
  }
  function granted(entry: Sources) {
    return !entry.overflow &&
      [...entry.origins].every((origin) => policy.isAllowed(origin));
  }
  function record(
    raw: string,
    frame = page.mainFrame(),
    ownerUrl = frame.url(),
  ) {
    if (!URL.canParse(raw)) return;
    const url = new URL(raw);
    if (url.protocol === "ws:") url.protocol = "http:";
    if (url.protocol === "wss:") url.protocol = "https:";
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    recordOrigin(sources(frame, ownerUrl), url.origin);
    // The main realm can keep a child's message after detachment or in
    // same-origin storage. Retain the contributor's grant for this tab/origin.
    const main = page.mainFrame();
    recordOrigin(
      entryFor(consoleContributors, frame === main ? ownerUrl : main.url()),
      url.origin,
    );
  }
  function recordRequest(request: HTTPRequest) {
    const frame = request.frame?.() ?? page.mainFrame();
    const raw = request.url();
    // A frame's navigation request belongs to the arriving document. Its frame
    // object can still report the departing URL until the navigation commits.
    const owner = request.isNavigationRequest?.() ? raw : frame.url();
    record(raw, frame, owner);
    for (const hop of request.redirectChain?.() ?? []) {
      record(hop.url(), frame, owner);
    }
  }
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) record(frame.url(), frame);
  });
  // Responses cover browser cache hits as well as intercepted requests.
  page.on("response", (response) => {
    if (response.fromServiceWorker?.()) history.uncertainVisualSource = true;
    recordRequest(response.request());
  });
  return {
    record,
    recordRequest,
    bindConsole() {
      const entry = entryFor(consoleContributors, page.mainFrame().url());
      return () => granted(entry);
    },
    bind(includeChildFrames = true, sameOrigin?: string): () => boolean {
      const frames = includeChildFrames
        ? [page.mainFrame(), ...page.frames()]
        : [page.mainFrame()];
      const retained = [...new Set(frames)].map((frame) =>
        sources(frame, frame.url())
      );
      if (sameOrigin) {
        retained.push(entryFor(consoleContributors, page.mainFrame().url()));
      }
      return () =>
        (!sameOrigin ||
          (!history.uncertainVisualSource && history.visualTargetCurrent())) &&
        retained.every((entry) =>
          granted(entry) &&
          (!sameOrigin ||
            [...entry.origins].every((origin) => origin === sameOrigin))
        );
    },
  };
}

/** True when the hostname is a literal IPv4 or bracketed IPv6 address. */
function isIpLiteralHostname(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[");
}

/** Extract a hostname for logging without exposing the full URL. */
function extractRequestHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "<unparseable>";
  }
}

/** Run SSRF and domain policy checks for an http(s) request host. */
async function enforceRequestHostPolicy(
  parsed: URL,
  options: BrowserRequestGuardOptions,
): Promise<Result<void, string>> {
  const hostname = parsed.hostname;
  const denied = {
    ok: false as const,
    error: `Browser request blocked by domain policy: ${hostname}`,
  };
  if (!options.domainPolicy.isAllowed(parsed.href)) return denied;
  if (isIpLiteralHostname(hostname)) {
    if (isPrivateIp(hostname)) {
      return {
        ok: false,
        error: `SSRF blocked: ${hostname} is a private/reserved IP`,
      };
    }
  } else {
    const dnsResult = await options.dnsCheck(hostname);
    if (!dnsResult.ok) return { ok: false, error: dnsResult.error };
  }
  if (!options.domainPolicy.isAllowed(parsed.href)) return denied;
  return { ok: true, value: undefined };
}

/**
 * Decide whether a single browser-originated request may proceed.
 *
 * http/https requests must pass the SSRF denylist (literal IP hosts are
 * checked directly; hostnames are DNS-resolved and every record checked)
 * and the domain policy. Non-network schemes (about:, data:, blob:) are
 * allowed. Anything else — including unparseable URLs — is denied.
 */
export async function enforceBrowserRequestPolicy(
  rawUrl: string,
  options: BrowserRequestGuardOptions,
): Promise<Result<void, string>> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Browser request blocked: unparseable URL" };
  }
  if (NO_EGRESS_SCHEMES.includes(parsed.protocol)) {
    return { ok: true, value: undefined };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Browser request blocked: unsupported scheme ${parsed.protocol}`,
    };
  }
  return await enforceRequestHostPolicy(parsed, options);
}

/** Abort an intercepted request, tolerating already-handled races. */
async function abortInterceptedRequest(request: HTTPRequest): Promise<void> {
  try {
    await request.abort("blockedbyclient");
  } catch (err) {
    log.error("Browser request abort failed", {
      operation: "installBrowserRequestGuard",
      err,
    });
  }
}

/** Continue an intercepted request, tolerating already-handled races. */
async function continueInterceptedRequest(
  request: HTTPRequest,
): Promise<void> {
  try {
    await request.continue();
  } catch (err) {
    log.error("Browser request continue failed", {
      operation: "installBrowserRequestGuard",
      err,
    });
  }
}

/** Validate one intercepted request and continue or abort it. */
async function dispatchInterceptedRequest(
  request: HTTPRequest,
  options: BrowserRequestGuardOptions,
): Promise<void> {
  const verdict = await enforceBrowserRequestPolicy(request.url(), options);
  if (verdict.ok) {
    try {
      const failure = options.assetFailure?.(request);
      if (failure) {
        if (failure.status === null) await abortInterceptedRequest(request);
        else {await request.respond({
            status: failure.status,
            contentType: failure.contentType ?? "text/plain",
            headers: {
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
            body: failure.body ?? "",
          });}
        return;
      }
    } catch {
      await abortInterceptedRequest(request);
      return;
    }
    options.resourceSources?.recordRequest(request);
    await continueInterceptedRequest(request);
    return;
  }
  log.warn("Browser request blocked at interception", {
    operation: "enforceBrowserRequestPolicy",
    hostname: extractRequestHostname(request.url()),
    reason: verdict.error,
  });
  await abortInterceptedRequest(request);
}

/**
 * Install CDP request interception that re-validates every request.
 *
 * Each request — main frame, subframe, subresource, and every redirect
 * hop — is checked against the SSRF denylist and domain policy at request
 * time; failures are aborted. Returns an error Result when interception
 * cannot be enabled — callers must fail closed and refuse to navigate.
 */
export async function installBrowserRequestGuard(
  page: Page,
  options: BrowserRequestGuardOptions,
): Promise<Result<void, string>> {
  try {
    await page.setRequestInterception(true);
  } catch (err) {
    log.error("Browser request interception enable failed", {
      operation: "installBrowserRequestGuard",
      err,
    });
    return {
      ok: false,
      error: "Browser request interception could not be enabled; " +
        "navigation refused (fail closed)",
    };
  }
  page.on("request", (request) => {
    void dispatchInterceptedRequest(request, options);
  });
  log.debug("Browser request guard installed", {
    operation: "installBrowserRequestGuard",
  });
  return { ok: true, value: undefined };
}
