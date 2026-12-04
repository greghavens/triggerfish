/**
 * Browser interaction tools for CDP-based automation.
 *
 * Provides navigate, snapshot, click, type, select, scroll, and wait
 * operations. Navigation enforces SSRF prevention (DNS resolve + IP
 * denylist) and domain policy checks. Screenshots return base64 PNG
 * with extracted text content.
 *
 * Tool definitions live in `tools_defs.ts`; executor logic in
 * `tools_executor.ts`. Types in `tools_types.ts`, navigation helpers
 * in `tools_navigation.ts`, page helpers in `tools_page.ts`.
 *
 * @module
 */

import { observeDecisionPage, actOnObservedControl } from "./decision_observation.ts";
import { actOnDescribedControl } from "./system_one_control.ts";
import { setTimeout as delay } from "node:timers/promises";
import { needsBrowserProfileAuthority } from "../../../core/security/browser_preferences.ts";
import {
  type BrowserPageCommand,
  requiresLiveBrowserSession,
} from "../../../core/security/browser_page_commands.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { hasSupportedPageArguments } from "../executor/page_command_defs.ts";
import {
  BrowserCommandRefused,
  clickMainElement,
} from "./page_interactions.ts";
import { createManagedPage, exactHttpUrl } from "./managed_page.ts";
import { isPageDiagnostic } from "./page_diagnostics.ts";
import { isPageRoute } from "./page_routes.ts";
import type { Page } from "puppeteer-core";
import type { Result } from "../../../core/types/classification.ts";
import { resolveAndCheck } from "../../web/domains.ts";
import type {
  BrowserTools,
  BrowserToolsConfig,
  DnsChecker,
  NavigateResult,
} from "./tools_types.ts";
import {
  enforceBrowserNavigationPolicy,
  navigateBrowserPage,
  parseNavigationUrl,
  revalidateFinalNavigationUrl,
} from "./tools_navigation.ts";
import { captureBrowserSnapshot, scrollBrowserPage } from "./tools_page.ts";

// ─── Barrel re-exports ──────────────────────────────────────────────────────

export {
  BROWSER_TOOLS_SYSTEM_PROMPT,
  buildBrowserToolDefinitions,
  getBrowserToolDefinitions,
} from "../executor/tools_defs.ts";
export {
  type AutoLaunchBrowserConfig,
  type BrowserExecutorHandle,
  type BrowserToolExecutorOptions,
  createAutoLaunchBrowserExecutor,
  createBrowserToolExecutor,
} from "../executor/tools_executor.ts";
export type {
  BrowserTools,
  BrowserToolsConfig,
  DnsChecker,
  NavigateResult,
  PageLink,
  ScrollDirection,
  SnapshotResult,
} from "./tools_types.ts";

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Create browser tools backed by a CDP page connection.
 *
 * All navigation checks SSRF denylist (via DNS resolution) and domain
 * policy before proceeding. Tool results follow the Result<T, E> pattern.
 *
 * @param config - Page, domain policy, and optional DNS checker
 * @returns BrowserTools for interacting with the browser page
 */
export function createBrowserTools(config: BrowserToolsConfig): BrowserTools {
  const dnsCheck: DnsChecker = config.dnsChecker ?? resolveAndCheck;
  const first = config.page as Page;
  const register = (page: Page) => createManagedPage(page, config, dnsCheck);
  const tabs = new Map([[crypto.randomUUID() as string, register(first)]]);
  let active = [...tabs.keys()][0];
  let tab = tabs.get(active)!;
  let selectionVersion = 0;
  let page = tab.page;
  let observationScope: object | undefined;
  let observerCurrent: (() => boolean) | undefined;

  function select(id: string) {
    if (active !== id) {
      selectionVersion++;
      tab.deselectDiagnostics();
      tab.clearVideo();
    }
    active = id;
    tab = tabs.get(id)!;
    page = tab.page;
  }
  async function runPageCommand(
    name: BrowserPageCommand,
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<Result<string, string>> {
    const current = () =>
      !context?.signal?.aborted && (context?.isDispatchCurrent?.() ?? true);
    try {
      if (!hasSupportedPageArguments(name, args)) {
        throw new BrowserCommandRefused("Invalid browser command arguments.");
      }
      if (!current()) {
        throw new BrowserCommandRefused("Browser authority changed.");
      }
      if (name === "browser_tab_list") {
        return {
          ok: true,
          value: JSON.stringify({
            active,
            tabs: [...tabs].filter(([, t]) => !t.page.isClosed()).map(([id]) =>
              id
            ),
          }),
        };
      }
      if (name === "browser_tab_new") {
        const url = exactHttpUrl(args.url);
        await tab.authorize(url);
        if (!current()) {
          throw new BrowserCommandRefused("Browser authority changed.");
        }
        const newPage = await page.browserContext().newPage();
        try {
          const created = register(newPage);
          const guard = await created.ensureGuard();
          if (!guard.ok) throw new BrowserCommandRefused(guard.error);
          await created.observeDialogs();
          if (!current()) {
            throw new BrowserCommandRefused("Browser authority changed.");
          }
          await created.duringAction(() =>
            newPage.goto(url, {
              waitUntil: "domcontentloaded",
              timeout: 30000,
            })
          );
          if (!created.sameDocument(url) || !current()) {
            throw new BrowserCommandRefused(
              "The new tab did not reach its approved URL.",
            );
          }
          const id = crypto.randomUUID();
          tabs.set(id, created);
          select(id);
          context?.bindResponseSource?.(() =>
            created.domainPolicy.isAllowed(url)
          );
          return { ok: true, value: JSON.stringify({ tab: id, url }) };
        } catch (error) {
          await newPage.close().catch(() => {});
          throw error;
        }
      }
      if (name === "browser_tab_select" || name === "browser_tab_close") {
        const id = typeof args.tab === "string" ? args.tab : "";
        const selected = tabs.get(id);
        if (!selected) throw new BrowserCommandRefused("Unknown managed tab.");
        if (name === "browser_tab_select") {
          await selected.execute(name, args, context);
          if (!current() || !selected.sameDocument(exactHttpUrl(args.url))) {
            throw new BrowserCommandRefused("The tab changed.");
          }
          await selected.page.bringToFront();
          if (!current() || !selected.sameDocument(exactHttpUrl(args.url))) {
            throw new BrowserCommandRefused("The selected tab changed.");
          }
          select(id);
        } else {
          // Keep one blank page ready when the user closes the last managed tab.
          let replacement: Page | undefined;
          if (tabs.size === 1) {
            replacement = await selected.page.browserContext().newPage();
          }
          try {
            if (!current() || tabs.get(id) !== selected) {
              throw new BrowserCommandRefused("The selected tab changed.");
            }
            await selected.page.close({ runBeforeUnload: false });
          } catch (error) {
            await replacement?.close();
            throw error;
          }
          tabs.delete(id);
          if (replacement) tabs.set(crypto.randomUUID(), register(replacement));
          if (active === id) select([...tabs.keys()][0]);
        }
        return { ok: true, value: JSON.stringify({ active }) };
      }
      const selected = tab;
      const version = selectionVersion;
      const boundToSelection = name === "browser_upload" ||
        (name === "browser_drop" &&
          (args.path !== undefined || args.paths !== undefined)) ||
        needsBrowserProfileAuthority(name) ||
        name.startsWith("browser_video_") || name === "browser_console" ||
        isPageDiagnostic(name) || isPageRoute(name);
      if (boundToSelection) {
        context?.bindResponseSource?.(() =>
          tab === selected && version === selectionVersion
        );
      }
      const value = await selected.execute(
        name,
        args,
        context,
        () => tab === selected && version === selectionVersion,
      );
      if (
        boundToSelection &&
        (tab !== selected || version !== selectionVersion || !current())
      ) {
        throw new BrowserCommandRefused("The selected tab changed.");
      }
      return { ok: true, value };
    } catch (error) {
      // Browser exceptions can carry markup, selectors, URLs or private page data.
      return {
        ok: false,
        error: error instanceof BrowserCommandRefused
          ? error.message
          : "The browser command could not complete on the authorized page.",
      };
    }
  }

  return {
    runPageCommand,
    async duringBrowserAction(name, action, context, args = {}) {
      if (observationScope !== context?.browserSessionScope) {
        if (
          observationScope && observerCurrent?.() &&
          requiresLiveBrowserSession(name, args)
        ) {
          return "Error: Browser control belongs to another endpoint.";
        }
        for (const managed of tabs.values()) managed.deselectDiagnostics();
        observationScope = context?.browserSessionScope;
        observerCurrent = context?.isBrowserSessionCurrent;
      }
      const videoTab = tab;
      if (!name.startsWith("browser_video_")) {
        videoTab.observeVideoCaller(context?.browserSessionScope);
      }
      const underlying = action;
      action = async () => {
        const result = await underlying();
        if (
          result && !result.startsWith("Error:") &&
          !name.startsWith("browser_video_")
        ) {
          context?.afterApprovedResponse?.(async (approved) => {
            const valid = () =>
              tab === videoTab && !context.signal?.aborted &&
              (context.isDispatchCurrent?.() ?? true);
            if (approved === result && valid()) {
              await videoTab.noteVideoAction(name, args, valid);
            }
          });
        }
        return result;
      };
      // Tab lifecycle commands address their own managed pages; dialog tools
      // explicitly own the modal they are armed to handle.
      if (
        name.startsWith("browser_tab_") || name.startsWith("browser_dialog_") ||
        name === "browser_close"
      ) return action();
      // Public dialog listeners run synchronously inside Puppeteer's CDP listener.
      // Let this event finish delivering its frame metadata before entering a tool.
      const selected = tab;
      await Promise.resolve();
      if (tab !== selected) return "Error: The selected tab changed.";
      if (!selected.observesCurrentTarget()) {
        return "Error: The browser target changed. Open a new managed tab.";
      }
      if (selected.hasDialog()) {
        return "Error: Respond to the pending page dialog first.";
      }
      const started = performance.now();
      const result = await selected.duringAction(action);
      if (!isPageDiagnostic(name) && tab === selected) {
        selected.recordAction(name, started);
      }
      return result;
    },
    async bindCurrentPage(expected, context, command) {
      const original = tab;
      try {
        const permits = await original.bindCurrentPage(
          expected,
          context,
          command,
        );
        return {
          ok: true,
          value: {
            valid: () => tab === original && permits.valid(),
            viewChanged: () => tab === original && permits.viewChanged(),
          },
        };
      } catch {
        return {
          ok: false,
          error: "The browser page is unavailable under the current policy.",
        };
      }
    },
    async navigate(
      url: string,
      context?: ToolExecutionContext,
    ): Promise<Result<NavigateResult, string>> {
      const original = tab;
      const permits = () =>
        tab === original && !context?.signal?.aborted &&
        (context?.isDispatchCurrent?.() ?? true);
      const parsed = parseNavigationUrl(url);
      if (!parsed.ok) return parsed;

      const guard = await tab.ensureGuard();
      if (!guard.ok) return guard;
      // Observe dialogs before navigation so a later call can respond to one
      // that is already open. Legacy injected page stubs need no CDP observer.
      if (typeof page.createCDPSession === "function") {
        await tab.observeDialogs();
        if (!original.observesCurrentTarget()) {
          return {
            ok: false,
            error: "The browser target changed. Open a new managed tab.",
          };
        }
      }
      const policy = await enforceBrowserNavigationPolicy(
        url,
        parsed.value.hostname,
        dnsCheck,
        tab.domainPolicy,
      );
      if (!policy.ok) return policy;
      if (!permits()) return { ok: false, error: "Browser authority changed." };

      if (original.hasDialog()) {
        return {
          ok: false,
          error: "Respond to the pending page dialog first.",
        };
      }
      let landed: ReturnType<typeof original.bindNavigationSource> | undefined;
      const nav = await original.duringAction(() =>
        navigateBrowserPage(page, url, () => {
          landed = original.bindNavigationSource();
        })
      );
      if (!nav.ok) return nav;
      if (!permits()) return { ok: false, error: "Browser authority changed." };
      const checked = await revalidateFinalNavigationUrl(
        nav.value,
        dnsCheck,
        tab.domainPolicy,
      );
      if (checked.ok) {
        const destination = checked.value.url;
        context?.bindResponseSource?.(() =>
          original.domainPolicy.isAllowed(url) &&
          original.domainPolicy.isAllowed(destination) && !!landed?.source()
        );
      }
      return permits() && landed?.current()
        ? checked
        : { ok: false, error: "Browser authority changed." };
    },

    snapshot(includeScreenshot) {
      return captureBrowserSnapshot(page, includeScreenshot);
    },

    observeControls: () => observeDecisionPage(page),
    actOnObservedControl: (id, action, current) => actOnObservedControl(page, id, action, current),
    actOnTarget: (action, target, ask, current) => actOnDescribedControl(page, action, target, ask, current),

    async click(
      selector: string,
      check?: () => boolean,
    ): Promise<Result<void, string>> {
      try {
        if (check) {
          const element = await page.$(selector);
          if (!element) throw new BrowserCommandRefused("Element unavailable.");
          try {
            await clickMainElement(page, element, () => {
              if (!check()) {
                throw new BrowserCommandRefused("Browser authority changed.");
              }
            });
          } finally {
            await element.dispose();
          }
        } else await page.click(selector);
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: `Click failed on "${selector}": ${(err as Error).message}`,
        };
      }
    },

    async type(
      selector: string,
      text: string,
    ): Promise<Result<void, string>> {
      try {
        await page.type(selector, text);
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: `Type failed on "${selector}": ${(err as Error).message}`,
        };
      }
    },

    async select(
      selector: string,
      value: string,
    ): Promise<Result<void, string>> {
      try {
        await page.select(selector, value);
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: `Select failed on "${selector}": ${(err as Error).message}`,
        };
      }
    },

    scroll(direction, amount?) {
      return scrollBrowserPage(page, direction, amount);
    },

    async wait(
      selector?: string,
      timeout = 10000,
      signal?: AbortSignal,
    ): Promise<Result<boolean, string>> {
      if (
        !Number.isSafeInteger(timeout) || timeout < 0 || timeout > 60000 ||
        (selector && timeout === 0)
      ) {
        return {
          ok: false,
          error:
            "Wait timeout must be at most 60000 milliseconds and positive when waiting for a selector.",
        };
      }
      try {
        signal?.throwIfAborted();
        if (selector) {
          const element = await page.waitForSelector(selector, {
            timeout,
            signal,
          });
          await element?.dispose();
        } else {
          await delay(timeout, undefined, { signal });
        }
        return { ok: true, value: true };
      } catch (err) {
        return {
          ok: false,
          error: `Wait failed: ${(err as Error).message}`,
        };
      }
    },

    async close(): Promise<Result<void, string>> {
      try {
        await page.browser().close();
        return { ok: true, value: undefined };
      } catch (err) {
        return {
          ok: false,
          error: `Browser close failed: ${(err as Error).message}`,
        };
      }
    },
  };
}
