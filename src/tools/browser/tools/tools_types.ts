/**
 * Type definitions for browser interaction tools.
 *
 * Defines the interfaces and types shared across navigation,
 * page interaction, and factory modules. All result types follow
 * the Result<T, E> pattern from core.
 *
 * @module
 */

import type { BrowserPageCommand } from "../../../core/security/browser_page_commands.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type { DomainPolicy } from "../domains.ts";

// ─── DNS ─────────────────────────────────────────────────────────────────────

/** DNS resolver + SSRF checker function signature. */
export type DnsChecker = (
  hostname: string,
) => Promise<Result<string, string>>;

// ─── Navigation ──────────────────────────────────────────────────────────────

/** Result returned by navigate. */
export interface NavigateResult {
  /** The final URL after navigation (may differ from input due to redirects). */
  readonly url: string;
  /** The page title. */
  readonly title: string;
  /** HTTP status code from the navigation response. */
  readonly statusCode: number;
}

// ─── Snapshot ────────────────────────────────────────────────────────────────

/** A link extracted from the page. */
export interface PageLink {
  /** Visible link text (trimmed). */
  readonly text: string;
  /** Resolved href URL. */
  readonly href: string;
}

/** Maximum number of links to extract per snapshot. */
export const MAX_SNAPSHOT_LINKS = 50;

/** Result returned by snapshot. */
export interface SnapshotResult {
  /** Base64-encoded PNG screenshot. */
  readonly screenshot: string;
  /** Extracted visible text content from the page. */
  readonly textContent: string;
  /** Links found on the page (text + href), capped at {@link MAX_SNAPSHOT_LINKS}. */
  readonly links: readonly PageLink[];
}

// ─── Scroll ──────────────────────────────────────────────────────────────────

/** Scroll direction. */
export type ScrollDirection = "up" | "down" | "left" | "right";

// ─── Configuration ───────────────────────────────────────────────────────────

/** Configuration for creating browser tools. */
export interface BrowserToolsConfig {
  /** The puppeteer Page instance (opaque). */
  readonly page: unknown;
  readonly getSessionTaint?: () => ClassificationLevel;
  /** Domain security policy. */
  readonly domainPolicy: DomainPolicy;
  /** DNS resolver + SSRF checker. Defaults to resolveAndCheck. */
  readonly dnsChecker?: DnsChecker;
}

// ─── Tools Interface ─────────────────────────────────────────────────────────

/** Browser tools interface for page interaction. */
export interface BrowserTools {
  /** Resolve unsolicited page dialogs while an ordinary call owns the browser queue. */
  duringBrowserAction?(
    name: string,
    action: () => Promise<string | null>,
    context?: ToolExecutionContext,
    args?: Record<string, unknown>,
  ): Promise<string | null>;
  /** Bind a legacy schema to the actual authorized page through asynchronous operations. */
  bindCurrentPage?(
    expected: unknown,
    context?: ToolExecutionContext,
    command?: string,
  ): Promise<
    Result<{ valid: () => boolean; viewChanged: () => boolean }, string>
  >;
  /** Perform a managed-page command against its policy-bound URL. */
  runPageCommand?(
    name: BrowserPageCommand,
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<Result<string, string>>;
  /** Navigate to a URL. Subject to SSRF check and domain policy. */
  navigate(
    url: string,
    context?: ToolExecutionContext,
  ): Promise<Result<NavigateResult, string>>;
  /** Take a page screenshot with text extraction. */
  snapshot(
    includeScreenshot?: boolean,
  ): Promise<Result<SnapshotResult, string>>;
  /** Click an element by CSS selector. */
  observeControls?(): Promise<import("./decision_observation.ts").BrowserDecisionPage>;
  actOnObservedControl?(id: string, action: import("./system_one_control.ts").DescribedAction, current: () => boolean): Promise<void>;
  actOnTarget?(action: import("./system_one_control.ts").DescribedAction, target: string, ask: import("../../../core/types/system_one.ts").AskSystemOne, current: () => boolean): Promise<void>;
  click(selector: string, check?: () => boolean): Promise<Result<void, string>>;
  /** Type text into an element by CSS selector. */
  type(selector: string, text: string): Promise<Result<void, string>>;
  /** Select a dropdown value by CSS selector. */
  select(selector: string, value: string): Promise<Result<void, string>>;
  /** Scroll the page in a given direction. */
  scroll(
    direction: ScrollDirection,
    amount?: number,
  ): Promise<Result<void, string>>;
  /** Wait for a selector to appear or a fixed duration. */
  wait(
    selector?: string,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<Result<boolean, string>>;
  /** Close the browser and end the session. */
  close(): Promise<Result<void, string>>;
}
