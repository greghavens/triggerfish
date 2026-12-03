/**
 * Auto-launching browser tool executor.
 *
 * Wraps the basic browser tool executor with lazy Chrome lifecycle
 * management. The browser is launched on the first browser_* tool call
 * and reused for subsequent calls. browser_close is intercepted to
 * avoid unnecessary launches.
 *
 * @module
 */

import type { ClassificationLevel } from "../../../core/types/classification.ts";
import { canAccessProfile } from "./watermark.ts";
import {
  isBrowserLifecycleAction,
  requiresLiveBrowserSession,
} from "../../../core/security/browser_page_commands.ts";
import { buildBrowserToolDefinitions } from "./tools_defs.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import type { LlmProvider } from "../../../core/types/llm.ts";
import type { BrowserManager } from "../manager/manager.ts";
import type { BrowserTools } from "../tools/tools.ts";
import { createBrowserTools } from "../tools/tools.ts";
import {
  type BrowserToolExecutorFn,
  createBrowserToolExecutor,
} from "./tools_executor_dispatch.ts";

// ─── Types ──────────────────────────────────────────────────────────────────

/** Configuration for the auto-launching browser tool executor. */
export interface AutoLaunchBrowserConfig {
  /** The browser manager that handles Chrome lifecycle. */
  readonly manager: BrowserManager;
  /** Agent ID for browser profile isolation. */
  readonly agentId: string;
  /** Read current session taint for watermark checks. */
  readonly getSessionTaint: () => ClassificationLevel;
  /** @deprecated Vision handoff requires the authorized execution context. */
  readonly visionProvider?: LlmProvider;
  /** @deprecated Vision handoff requires the authorized execution context. */
  readonly primaryProvider?: LlmProvider;
}

/** Handle returned by createAutoLaunchBrowserExecutor for lifecycle management. */
export interface BrowserExecutorHandle {
  /** The tool executor function — route browser_* tool calls through this. */
  readonly executor: BrowserToolExecutorFn;
  /** Close the browser and reset state. Call on session reset. */
  readonly close: () => Promise<void>;
}

// ─── Mutable State ──────────────────────────────────────────────────────────

/** Internal mutable state for the auto-launch executor. */
interface AutoLaunchState {
  page?: unknown;
  tools: BrowserTools | undefined;
  inner: BrowserToolExecutorFn | undefined;
}

// ─── Launch & Close ─────────────────────────────────────────────────────────

/** Launch Chrome via BrowserManager and wire up the inner executor. */
async function launchBrowserForAgent(
  config: AutoLaunchBrowserConfig,
  state: AutoLaunchState,
): Promise<string | null> {
  const result = await config.manager.launch(
    config.agentId,
    config.getSessionTaint(),
  );
  if (!result.ok) {
    return `Browser launch failed: ${result.error}`;
  }

  if (state.tools && state.page === result.value.page) return null;
  state.page = result.value.page;
  state.tools = createBrowserTools({
    getSessionTaint: config.getSessionTaint,
    page: result.value.page,
    domainPolicy: config.manager.domainPolicy,
  });
  state.inner = createBrowserToolExecutor(state.tools);
  return null;
}

/** Close the browser via BrowserManager and reset state. */
async function closeBrowserForAgent(
  config: AutoLaunchBrowserConfig,
  state: AutoLaunchState,
): Promise<void> {
  if (state.tools || config.manager.isRunning(config.agentId)) {
    await config.manager.close(config.agentId);
  }
  state.page = undefined;
  state.tools = undefined;
  state.inner = undefined;
}

function browserProfileGrant(
  config: AutoLaunchBrowserConfig,
  lifetimeCurrent: () => boolean,
  exact = false,
) {
  const { manager, agentId } = config;
  const session = manager.observeSession(agentId);
  const taint = config.getSessionTaint();
  const current = () =>
    lifetimeCurrent() && taint === config.getSessionTaint() &&
    session.current(taint);
  const authorize = async () => {
    if (!current()) return false;
    try {
      const floor = await manager.getProfileWatermark(agentId);
      return current() &&
        (floor === null
          ? session.id === null
          : (exact ? floor === taint : canAccessProfile(floor, taint)));
    } catch {
      return false;
    }
  };
  return { session, current, authorize };
}

/** Inspect metadata only. The cache grant outlives dispatch and rereads persistent policy. */
async function listBrowserSessions(
  config: AutoLaunchBrowserConfig,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  lifetimeCurrent: () => boolean,
): Promise<string> {
  if (Object.keys(input).length) {
    return "Error: Browser session list takes no arguments.";
  }
  const { session, current, authorize } = browserProfileGrant(
    config,
    lifetimeCurrent,
  );
  if (
    !await authorize() || !current() || context?.signal?.aborted ||
    !(context?.isDispatchCurrent?.() ?? true)
  ) return "Error: Managed browser session metadata unavailable.";
  context?.bindResponseSource?.(current, authorize);
  return JSON.stringify({
    sessions: session.id === null ? [] : [{ id: session.id }],
  });
}

/** Handle browser_close without auto-launching the browser. */
async function dispatchAutoLaunchClose(
  config: AutoLaunchBrowserConfig,
  state: AutoLaunchState,
  current: () => boolean,
): Promise<string> {
  if (config.manager.isRunning(config.agentId)) {
    const allowed = await config.manager.launch(
      config.agentId,
      config.getSessionTaint(),
    );
    if (!allowed.ok) return `Browser close failed: ${allowed.error}`;
    if (!current()) return "Error: Browser authority changed.";
    await closeBrowserForAgent(config, state);
    return "Browser closed.";
  }
  state.tools = undefined;
  state.page = undefined;
  state.inner = undefined;
  return "Browser is not running.";
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Create a browser tool executor that auto-launches Chrome on first use.
 *
 * This is the primary entry point for wiring browser tools into any
 * orchestrator or channel. The browser is launched lazily on the first
 * `browser_*` tool call, using the BrowserManager for detection and
 * lifecycle. Subsequent calls reuse the existing connection.
 *
 * @param config - Manager, agent ID, and taint accessor
 * @returns Handle with the executor function and a close() for cleanup
 */
export function createAutoLaunchBrowserExecutor(
  config: AutoLaunchBrowserConfig,
): BrowserExecutorHandle {
  const state: AutoLaunchState = { tools: undefined, inner: undefined };
  let detached = false, view = 0;
  let controlScope: object | undefined;
  let controllerCurrent: (() => boolean) | undefined;

  async function lifecycle(
    name: string,
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) {
    const owner = context?.isBrowserSessionCurrent;
    const commit = context?.afterApprovedResponse;
    const { manager, agentId } = config;
    const binding = manager.observeSession(agentId);
    const label = config.getSessionTaint();
    const epoch = lifetime;
    const live = () =>
      !!owner?.() && epoch === lifetime &&
      !context?.signal?.aborted && context?.isDispatchCurrent?.() === true &&
      config.getSessionTaint() === label;
    const authorize = async () => {
      if (!live() || !binding.current(label)) return false;
      const floor = await manager.getProfileWatermark(agentId);
      return live() && binding.current(label) &&
        (floor === null ? !binding.id : canAccessProfile(floor, label));
    };
    const refuse = () => {
      context?.onDispatchDenied?.();
      return "Error: Managed browser lifecycle operation unavailable.";
    };
    if (!owner || !commit || !await authorize()) return refuse();
    const external = name === "browser_attach" ? args.cdp : undefined;
    if (
      name === "browser_attach"
        ? external !== undefined
          ? Object.keys(args).length !== 1 || typeof external !== "string" ||
            !external.length || external.length > 2048
          : Object.keys(args).length !== 1 ||
            typeof args.session_id !== "string" ||
            args.session_id !== binding.id
        : Object.keys(args).length !== 0
    ) return refuse();
    if (name === "browser_detach" && !binding.id) return refuse();
    if (
      name === "browser_delete_data" && (binding.id || !manager.eraseProfile)
    ) return refuse();
    if (name === "browser_kill_all" && !manager.terminate) return refuse();
    const output = "Done.";
    commit(async (approved) => {
      if (approved !== output || !await authorize()) {
        throw new Error("Browser authority changed");
      }
      if (name === "browser_attach" && typeof external === "string") {
        const attached = await manager.attachExternal?.(
          agentId,
          label,
          external,
        );
        if (!attached?.ok) {
          throw new Error(attached?.error ?? "Browser attach failed");
        }
        if (detached) {
          view++;
          detached = false;
        }
        return;
      }
      if (name === "browser_attach" || name === "browser_detach") {
        const next = name === "browser_detach";
        if (next !== detached) {
          view++;
          detached = next;
        }
        return;
      }
      if (name === "browser_delete_data") {
        await manager.eraseProfile!(
          agentId,
          label,
          () => live() && binding.current(label),
        );
      } else {await manager.terminate!(agentId, label, () =>
          live() && binding.current(label));}
      view++;
      detached = false;
      state.page = state.tools = state.inner = undefined;
    });
    return output;
  }

  const invoke: BrowserToolExecutorFn = async (
    name: string,
    input: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string | null> => {
    if (!name.startsWith("browser_")) return null;

    const current = () =>
      !context?.signal?.aborted && (context?.isDispatchCurrent?.() ?? true);
    if (!current()) return "Error: Browser authority changed.";
    if (isBrowserLifecycleAction(name)) {
      return await lifecycle(name, input, context);
    }
    if (name === "browser_session_list") {
      const epoch = lifetime;
      return listBrowserSessions(
        config,
        input,
        context,
        () => epoch === lifetime,
      );
    }
    if (name === "browser_close") {
      const result = await dispatchAutoLaunchClose(config, state, current);
      if (!config.manager.isRunning(config.agentId)) {
        detached = false;
        view++;
      }
      return result;
    }
    if (detached) {
      return "Error: Attach the managed browser before using page commands.";
    }

    if (controlScope !== context?.browserSessionScope) {
      if (
        controlScope && controllerCurrent?.() &&
        requiresLiveBrowserSession(name, input)
      ) {
        return "Error: Browser control belongs to another endpoint.";
      }
      controlScope = context?.browserSessionScope;
      controllerCurrent = context?.isBrowserSessionCurrent;
      view++;
    }
    const stamp = view, epoch = lifetime;
    const connected = () => !detached && stamp === view && epoch === lifetime;
    context?.bindResponseSource?.(connected);
    if (
      requiresLiveBrowserSession(name, input) &&
      !context?.isBrowserSessionCurrent?.()
    ) return "Error: A live owner browser session is required.";
    const launchError = await launchBrowserForAgent(config, state);
    if (launchError) return launchError;
    if (!connected() || !current()) return "Error: Browser authority changed.";
    if (requiresLiveBrowserSession(name, input)) {
      const access = browserProfileGrant(
        config,
        () => connected() && context?.isBrowserSessionCurrent?.() === true,
        true,
      );
      if (!access.session.id || !await access.authorize() || !current()) {
        return "Error: Managed browser profile authority is unavailable.";
      }
      context?.bindResponseSource?.(access.current, access.authorize);
      return state.inner!(name, input, {
        ...context,
        reauthorizeBrowserProfile: access.authorize,
        isBrowserSessionCurrent: access.current,
        isDispatchCurrent: () => connected() && current() && access.current(),
        ...(context?.afterApprovedResponse &&
          {
            afterApprovedResponse: (commit) =>
              context.afterApprovedResponse!(async (text) => {
                if (!await access.authorize() || !current()) {
                  throw new Error("Managed browser profile authority changed.");
                }
                await commit(text);
              }),
          }),
      });
    }
    return state.inner!(name, input, {
      ...context,
      isDispatchCurrent: () => connected() && current(),
      ...(context?.isBrowserSessionCurrent &&
        {
          isBrowserSessionCurrent: () =>
            connected() && context.isBrowserSessionCurrent!(),
        }),
    });
  };

  // Pointer/key state, selected tabs, and profile watermark updates belong to one browser.
  let queue = Promise.resolve();
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const task = queue.then(run);
    queue = task.then(() => {}, () => {});
    return task;
  }
  let lifetime = 0;
  const names = new Set(buildBrowserToolDefinitions().map((tool) => tool.name));
  const executor: BrowserToolExecutorFn = (name, input, context) => {
    if (!names.has(name)) return Promise.resolve(null);
    const epoch = lifetime;
    return enqueue(() =>
      invoke(name, input, {
        ...context,
        isDispatchCurrent: () =>
          epoch === lifetime && (context?.isDispatchCurrent?.() ?? true),
      })
    );
  };
  const close = (): Promise<void> => {
    lifetime++;
    detached = false;
    // Interrupt outstanding page I/O, then retire a launch that was in flight.
    const closing = closeBrowserForAgent(config, state);
    return enqueue(async () => {
      await closing;
      await closeBrowserForAgent(config, state);
    });
  };

  return { executor, close };
}
