/** @module tools/browser/tools/managed_page */

import type { CDPSession, Page } from "puppeteer-core";
import {
  isBrowserStorageCommand,
  needsBrowserProfileAuthority,
} from "../../../core/security/browser_preferences.ts";
import { runBrowserStorage } from "./page_preferences.ts";
import type { BrowserPageCommand } from "../../../core/security/browser_page_commands.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import type { BrowserToolsConfig, DnsChecker } from "./tools_types.ts";
import {
  enforceBrowserNavigationPolicy,
  parseNavigationUrl,
} from "./tools_navigation.ts";
import { reviewPageDesign } from "./page_annotation.ts";
import { createPageVideo } from "./page_video.ts";
import { isBrowserCookieCommand } from "../../../core/security/browser_cookie_preferences.ts";
import { highlightPage, readPageProjection } from "./page_projections.ts";
import { createPreferenceState } from "./page_preference_state.ts";
import { runCookiePreference } from "./page_cookie_preferences.ts";
import { stagePageFileTransfer } from "./page_file_transfer.ts";
import { observePageConsole } from "./page_console.ts";
import {
  isPageDiagnostic,
  observePageDiagnostics,
} from "./page_diagnostics.ts";
import { createPageRoutes, isPageRoute } from "./page_routes.ts";
import { bindFrameSources, commandFrameScope } from "./frame_authority.ts";
import {
  createBrowserResourceSources,
  installBrowserRequestGuard,
} from "./tools_request_guard.ts";
import {
  BrowserCommandRefused,
  clickMainElement,
  frameClient,
  pageElement,
  runPageInteraction,
  textArgument,
} from "./page_interactions.ts";

function exactHttpUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new BrowserCommandRefused("An exact HTTP(S) URL is required.");
  }
  const result = parseNavigationUrl(value);
  if (!result.ok || result.value.username || result.value.password) {
    throw new BrowserCommandRefused(
      "An HTTP(S) URL without embedded credentials is required.",
    );
  }
  return result.value.href;
}

/** One managed main document. Never resolve a Puppeteer target from model input. */
export function createManagedPage(
  page: Page,
  config: BrowserToolsConfig,
  dns: DnsChecker,
) {
  let guard: ReturnType<typeof installBrowserRequestGuard> | undefined;
  let consoleHistory: ReturnType<typeof observePageConsole> | undefined;
  let diagnostics: ReturnType<typeof observePageDiagnostics> | undefined;
  const preferenceState = createPreferenceState();
  const routes = createPageRoutes(page);
  page.on("close", () => consoleHistory?.clear());
  const video = createPageVideo(page);
  page.on("close", () => video.clear());
  let documentVersion = 0;
  let frameVersion = 0;
  for (const event of ["frameattached", "framedetached"] as const) {
    page.on(event, () => {
      frameVersion++;
      video.clear();
      consoleHistory?.clear();
    });
  }
  const held = new Set<string>();
  const allowedClassification = (url: string) =>
    !config.getSessionTaint ||
    config.domainPolicy.getClassification(url) === config.getSessionTaint();

  const domainPolicy = {
    ...config.domainPolicy,
    isAllowed(url: string) {
      return config.domainPolicy.isAllowed(url) && allowedClassification(url);
    },
  };
  const resources = createBrowserResourceSources(page, domainPolicy);
  page.on("framenavigated", (frame) => {
    frameVersion++;
    video.clear();
    if (frame === page.mainFrame()) documentVersion++;
    if (frame === page.mainFrame()) routes.clear();
    else consoleHistory?.clear();
  });

  function ensureGuard() {
    if (!guard) {
      const attempt = installBrowserRequestGuard(page, {
        dnsCheck: dns,
        resourceSources: resources,
        assetFailure: routes.match,
        domainPolicy,
      });
      guard = attempt;
      void attempt.then((result) => {
        // The installer returns an error only before registering a listener.
        if (!result.ok && guard === attempt) guard = undefined;
      });
    }
    return guard;
  }

  async function authorize(url: string) {
    const requested = new URL(url);
    const verdict = await enforceBrowserNavigationPolicy(
      url,
      requested.hostname,
      dns,
      domainPolicy,
    );
    if (!verdict.ok) {
      throw new BrowserCommandRefused("Page access denied by network policy.");
    }
  }

  let dialogClient: CDPSession | undefined;
  let networkClient: CDPSession | undefined;
  function observesCurrentTarget(): boolean {
    // A prerender activation can replace Puppeteer's primary client while keeping the URL.
    return !dialogClient || (!page.isClosed() && !dialogClient.detached &&
      networkClient?.detached === false &&
      frameClient(page.mainFrame()) === dialogClient);
  }
  function sameDocument(url: string): boolean {
    return observesCurrentTarget() && !page.isClosed() && page.url() === url &&
      domainPolicy.isAllowed(url);
  }

  async function history(
    client: CDPSession,
    direction: number,
    destination: string,
    current: () => boolean,
    checkOriginal: () => void,
  ): Promise<string> {
    const { entries, currentIndex } = await client.send(
      "Page.getNavigationHistory",
    );
    checkOriginal();
    const entry = entries[currentIndex + direction];
    if (!entry || entry.url !== destination || !current()) {
      throw new BrowserCommandRefused(
        "History destination changed or is unavailable.",
      );
    }
    // Use the verified entry ID, never a relative browser action after the check.
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 }),
      client.send("Page.navigateToHistoryEntry", { entryId: entry.id }),
    ]);
    if (!current() || !sameDocument(destination)) {
      throw new BrowserCommandRefused("History destination changed.");
    }
    return "Done.";
  }

  let dialogSession: Promise<CDPSession> | undefined;
  type PendingDialog = { url: string; frameId: string; type: string };
  let pendingDialog: PendingDialog | undefined;
  let dialogVersion = 0;
  let mainFrameId: string | undefined;
  let dismissUnsolicited = false;
  let activeActions = 0;
  async function duringAction<T>(action: () => Promise<T>) {
    activeActions++;
    try {
      return await action();
    } finally {
      activeActions--;
    }
  }
  let notifyDialog: ((event: PendingDialog) => void) | undefined;
  async function observeDialogs() {
    if (!dialogSession) {
      dialogSession = (async () => {
        // Puppeteer emits the page dialog from this same CDP event. A separate
        // session can report it after another tool has already entered the tab.
        const client = frameClient(page.mainFrame());
        dialogClient = client;
        consoleHistory = observePageConsole(client, domainPolicy.isAllowed);
        diagnostics = observePageDiagnostics(client, domainPolicy.isAllowed);
        client.on("Page.javascriptDialogOpening", (event) => {
          dialogVersion++;
          pendingDialog = {
            url: event.url,
            frameId: event.frameId,
            type: event.type,
          };
          if (
            dismissUnsolicited || event.type === "beforeunload" ||
            (activeActions > 0 && !notifyDialog)
          ) {
            void client.send("Page.handleJavaScriptDialog", { accept: false })
              .catch(() => {});
          } else notifyDialog?.(pendingDialog);
        });
        client.on("Page.javascriptDialogClosed", () => {
          pendingDialog = undefined;
        });
        client.on("Page.frameNavigated", ({ frame }) => {
          if (!frame.parentId) {
            mainFrameId = frame.id;
            dismissUnsolicited = false;
          }
        });
        const network = await page.createCDPSession();
        networkClient = network;
        network.on("Network.webSocketCreated", ({ url }) => {
          const normalized = url.replace(/^ws:/, "http:").replace(
            /^wss:/,
            "https:",
          );
          if (domainPolicy.isAllowed(normalized)) resources.record(normalized);
        });
        await network.send("Network.enable");
        const { frameTree } = await client.send("Page.getFrameTree");
        mainFrameId = frameTree.frame.id;
        diagnostics.initialize(
          mainFrameId,
          frameTree.frame.loaderId,
          frameTree.frame.url + (frameTree.frame.urlFragment ?? ""),
        );
        return client;
      })();
    }
    return await dialogSession;
  }

  async function respondToDialog(
    name: BrowserPageCommand,
    args: Record<string, unknown>,
    url: string,
    check: () => void,
  ) {
    const client = await observeDialogs();
    const frameId = mainFrameId;
    const promptText = args.text === undefined
      ? undefined
      : textArgument(args, "text", 4096);
    async function respond(event: PendingDialog) {
      check();
      if (
        pendingDialog !== event || event.url !== url ||
        event.frameId !== frameId || event.type === "beforeunload"
      ) {
        throw new BrowserCommandRefused(
          "The dialog is outside the selected main document.",
        );
      }
      if (promptText !== undefined && event.type !== "prompt") {
        throw new BrowserCommandRefused("Text is accepted only by a prompt.");
      }
      await client.send("Page.handleJavaScriptDialog", {
        accept: name === "browser_dialog_accept",
        promptText,
      });
    }
    if (args.selector === undefined) {
      if (!pendingDialog) {
        throw new BrowserCommandRefused(
          "No bound JavaScript dialog is pending.",
        );
      }
      await respond(pendingDialog);
    } else {
      if (pendingDialog) {
        throw new BrowserCommandRefused("A dialog is already pending.");
      }
      if (dismissUnsolicited) {
        throw new BrowserCommandRefused(
          "Reload the page before arming another dialog after a timeout.",
        );
      }
      const element = await pageElement(page, textArgument(args, "selector"));
      const opened = Promise.withResolvers<PendingDialog>();
      const deadline = Promise.withResolvers<never>();
      const timer = setTimeout(
        () =>
          deadline.reject(
            new BrowserCommandRefused(
              "The dialog did not complete before the deadline.",
            ),
          ),
        3000,
      );
      let observed = false;
      activeActions++;
      try {
        check();
        notifyDialog = (event) => {
          observed = true;
          notifyDialog = undefined;
          opened.resolve(event);
        };
        await Promise.race([
          Promise.all([
            clickMainElement(page, element, check),
            opened.promise.then(respond),
          ]),
          deadline.promise,
        ]);
      } catch (error) {
        // A timed-out click can open a dialog at any later point in this same
        // document. Only a new document may arm another selector after timeout.
        if (!observed) dismissUnsolicited = true;
        notifyDialog = undefined;
        if (pendingDialog) {
          await client.send("Page.handleJavaScriptDialog", { accept: false })
            .catch(() => {});
        }
        throw error;
      } finally {
        clearTimeout(timer);
        activeActions--;
        notifyDialog = undefined;
        await element.dispose();
      }
    }
    return "Done.";
  }

  async function bindCurrentPage(
    expected: unknown,
    context?: ToolExecutionContext,
    command = "",
  ) {
    const strictVisual = command === "browser_show_annotate" ||
      command.startsWith("browser_video_");
    if (strictVisual) await observeDialogs();
    const url = exactHttpUrl(expected ?? page.url());
    const version = documentVersion;
    const frames = frameVersion;
    const dialogs = dialogVersion;
    const profileState = needsBrowserProfileAuthority(command);
    if (
      profileState || command === "browser_upload" ||
      command === "browser_highlight"
    ) await observeDialogs();
    const scope = commandFrameScope(command);
    if (
      pendingDialog && command !== "browser_dialog_accept" &&
      command !== "browser_dialog_dismiss"
    ) {
      throw new BrowserCommandRefused(
        "Respond to the pending page dialog first.",
      );
    }
    const videoOrigin = strictVisual ? new URL(url).origin : undefined;
    const resourceAllowed = resources.bind(scope !== "main", videoOrigin);
    const consoleAllowed =
      command === "browser_console" || command === "browser_eval" ||
        command === "browser_run_code" || isPageDiagnostic(command)
        ? resources.bindConsole()
        : undefined;
    const active = () =>
      !page.isClosed() && !context?.signal?.aborted &&
      (context?.isDispatchCurrent?.() ?? true);
    const unchanged = () =>
      documentVersion === version && sameDocument(url) &&
      (!(profileState || command === "browser_highlight") ||
        !pendingDialog && dialogs === dialogVersion) &&
      (scope === "main" || frames === frameVersion);
    let sources = new Set([url]);
    const sourceAllowed = () =>
      resourceAllowed() && (consoleAllowed?.() ?? true) &&
      [...sources].every((source) => domainPolicy.isAllowed(source));
    const valid = () => active() && unchanged() && sourceAllowed();
    if (!valid()) {
      throw new BrowserCommandRefused(
        "The selected page or its authority changed.",
      );
    }
    const guard = await ensureGuard();
    if (!guard.ok) throw new BrowserCommandRefused(guard.error);
    await authorize(url);
    if (!valid()) {
      throw new BrowserCommandRefused(
        "The selected page or its authority changed.",
      );
    }
    sources = await bindFrameSources(page, url, scope, authorize);
    if (!valid()) {
      throw new BrowserCommandRefused(
        "The selected page or its authority changed.",
      );
    }
    context?.bindResponseSource?.(
      command === "browser_console" || profileState
        ? () => unchanged() && sourceAllowed()
        : sourceAllowed,
    );
    return {
      valid,
      sourceCurrent: () => unchanged() && sourceAllowed(),
      viewChanged: () =>
        active() && sourceAllowed() &&
        (documentVersion !== version ||
          (scope !== "main" && frames !== frameVersion)),
    };
  }

  async function execute(
    name: BrowserPageCommand,
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
    selected: () => boolean = () => true,
  ): Promise<string> {
    const expected = exactHttpUrl(args.url);
    const alive = () =>
      !context?.signal?.aborted && (context?.isDispatchCurrent?.() ?? true) &&
      !page.isClosed();
    const isHistory = name === "browser_go_back" ||
      name === "browser_go_forward";
    const original = isHistory ? exactHttpUrl(page.url()) : expected;
    const triggerDialog = args.selector !== undefined &&
      (name === "browser_dialog_accept" || name === "browser_dialog_dismiss");
    const fileTransfer = name === "browser_upload" || name === "browser_drop" &&
        (args.path !== undefined || args.paths !== undefined);
    const binding = await bindCurrentPage(
      original,
      context,
      triggerDialog
        ? "browser_dialog_trigger"
        : fileTransfer
        ? "browser_upload"
        : name === "browser_fill" && args.submit === true
        ? "browser_press"
        : name,
    );
    const check = () => {
      if (!binding.valid()) {
        throw new BrowserCommandRefused(
          "The selected page or its authority changed.",
        );
      }
    };
    check();
    if (
      name === "browser_highlight" &&
      (context?.afterApprovedResponse || args.style !== undefined ||
        args.selector === undefined)
    ) {
      if (!context?.afterApprovedResponse) {
        throw new BrowserCommandRefused(
          "The managed highlight is unavailable.",
        );
      }
      const current = () => {
        check();
        if (!selected() || pendingDialog) {
          throw new BrowserCommandRefused("The selected tab changed.");
        }
      };
      await highlightPage(page, args, current, true);
      context.afterApprovedResponse(async (text) => {
        if (text !== "Done.") {
          throw new BrowserCommandRefused(
            "The managed highlight is unavailable.",
          );
        }
        if (
          !await context.reauthorizeBrowserProfile?.() ||
          !context.isBrowserSessionCurrent?.()
        ) {
          throw new BrowserCommandRefused(
            "The managed highlight is unavailable.",
          );
        }
        await duringAction(() => highlightPage(page, args, current));
      });
      return "Done.";
    }
    if (name === "browser_eval" || name === "browser_run_code") {
      if (!await context?.reauthorizeBrowserProfile?.()) {
        throw new BrowserCommandRefused(
          "The selected document is unavailable.",
        );
      }
      return await readPageProjection(page, name, args, () => {
        check();
        if (!selected()) {
          throw new BrowserCommandRefused("The selected tab changed.");
        }
      }, context);
    }
    if (name === "browser_show_annotate") {
      const current = () =>
        selected() && !pendingDialog && binding.sourceCurrent();
      context?.bindResponseSource?.(current);
      return await reviewPageDesign(
        page,
        context,
        () => current() && binding.valid(),
      );
    }
    if (
      isBrowserCookieCommand(name) || name === "browser_state_save" ||
      name === "browser_state_load"
    ) {
      if (!config.getSessionTaint) {
        throw new BrowserCommandRefused(
          "The managed document classification is unavailable.",
        );
      }
      const guarded = context?.afterApprovedResponse
        ? {
          ...context,
          afterApprovedResponse: (commit: (text: string) => Promise<void>) =>
            context.afterApprovedResponse!((text) =>
              duringAction(() => commit(text))
            ),
        }
        : context;
      const current = () => {
        check();
        if (!selected()) {
          throw new BrowserCommandRefused("The selected tab changed.");
        }
      };
      return isBrowserCookieCommand(name)
        ? await runCookiePreference(
          name,
          args,
          page,
          expected,
          guarded,
          current,
        )
        : await preferenceState.run(
          name,
          args,
          page,
          expected,
          guarded,
          current,
        );
    }
    if (isBrowserStorageCommand(name)) {
      if (!config.getSessionTaint) {
        throw new BrowserCommandRefused(
          "The managed document classification is unavailable.",
        );
      }
      const guarded = context?.afterApprovedResponse
        ? {
          ...context,
          afterApprovedResponse: (commit: (text: string) => Promise<void>) =>
            context.afterApprovedResponse!((text) =>
              duringAction(() => commit(text))
            ),
        }
        : context;
      return runBrowserStorage(name, args, page, expected, guarded, () => {
        check();
        if (!selected()) {
          throw new BrowserCommandRefused("The selected tab changed.");
        }
      });
    }
    if (name.startsWith("browser_video_")) {
      return await video.run(
        name,
        args,
        context,
        () => selected() && !pendingDialog && binding.sourceCurrent(),
      );
    }
    if (name === "browser_console") {
      if (!consoleHistory) {
        throw new BrowserCommandRefused("The managed console is unavailable.");
      }
      const result = consoleHistory.read(expected, args.level);
      context?.bindResponseSource?.(result.current);
      check();
      return result.value;
    }
    if (fileTransfer) {
      const transferCurrent = () => {
        check();
        if (!selected() || pendingDialog) {
          throw new BrowserCommandRefused(
            "The selected document is unavailable.",
          );
        }
      };
      return stagePageFileTransfer(
        page,
        name === "browser_upload",
        args,
        expected,
        context?.afterApprovedResponse &&
          {
            ...context,
            afterApprovedResponse: (commit) =>
              context.afterApprovedResponse!((text) =>
                duringAction(() => commit(text))
              ),
          },
        transferCurrent,
      );
    }
    if (isHistory) {
      context?.bindResponseSource?.(() => domainPolicy.isAllowed(expected));
      await authorize(expected);
      const client = await page.createCDPSession();
      try {
        check();
        return await history(
          client,
          name === "browser_go_back" ? -1 : 1,
          expected,
          () => alive() && domainPolicy.isAllowed(expected),
          check,
        );
      } finally {
        await client.detach();
      }
    }
    check();
    if (isPageDiagnostic(name)) {
      if (!diagnostics) {
        throw new BrowserCommandRefused("Document diagnostics unavailable.");
      }
      return diagnostics.run(name, args, context, binding.sourceCurrent);
    }
    if (isPageRoute(name)) {
      return routes.run(name, args, context, binding.sourceCurrent);
    }
    if (name === "browser_resume") {
      const client = await page.createCDPSession();
      try {
        check();
        await client.send("Debugger.enable", { maxScriptsCacheSize: 0 });
        check();
        await client.send("Debugger.resume");
        check();
        return "Done.";
      } catch {
        throw new BrowserCommandRefused(
          "The authorized managed page could not be resumed.",
        );
      } finally {
        await client.detach();
      }
    }
    if (name === "browser_reload") {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 10000 });
      if (!alive() || !sameDocument(expected)) {
        throw new BrowserCommandRefused("Reload landed on a different page.");
      }
      return "Done.";
    }
    if (name === "browser_dialog_accept" || name === "browser_dialog_dismiss") {
      return await respondToDialog(name, args, expected, check);
    }
    if (name === "browser_tab_close" || name === "browser_tab_select") {
      return "Done.";
    }
    const result = await runPageInteraction(
      name,
      args,
      page,
      check,
      held,
      binding.viewChanged,
    );
    if (result === "Done." && binding.viewChanged()) return "Done.";
    check();
    return result;
  }

  return {
    page,
    clearVideo: video.clear,
    observeVideoCaller: video.observeCaller,
    noteVideoAction: video.noteAction,
    deselectDiagnostics() {
      diagnostics?.clear();
      routes.clear();
    },
    recordAction: (name: string, start: number) =>
      diagnostics?.action(name, start),
    ensureGuard,
    duringAction,
    hasDialog: () => !!pendingDialog,
    bindNavigationSource() {
      const version = documentVersion;
      const source = resources.bind(false);
      return {
        source,
        current: () =>
          observesCurrentTarget() && source() && version === documentVersion,
      };
    },
    authorize,
    observeDialogs,
    observesCurrentTarget,
    execute,
    sameDocument,
    bindCurrentPage,
    domainPolicy,
  };
}

export { exactHttpUrl };
