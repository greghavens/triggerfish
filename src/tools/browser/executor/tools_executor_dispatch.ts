/**
 * Browser tool executor — dispatches browser_* tool calls.
 *
 * Creates a chain-compatible executor backed by a BrowserTools instance.
 * Returns null for unknown tool names, allowing chaining with other executors.
 *
 * @module
 */

import {
  isBrowserLifecycleAction,
  isBrowserPageCommand,
} from "../../../core/security/browser_page_commands.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import type { LlmProvider } from "../../../core/types/llm.ts";
import type { BrowserTools } from "../tools/tools.ts";
import {
  dispatchClick,
  dispatchClose,
  dispatchDescribe,
  dispatchDescribedControl,
  dispatchNavigate,
  dispatchScroll,
  dispatchSelect,
  dispatchSnapshot,
  dispatchType,
  dispatchWait,
} from "./tools_dispatch_handlers.ts";

// ─── Types ──────────────────────────────────────────────────────────────────

/** Options for the browser tool executor. */
export interface BrowserToolExecutorOptions {
  /** BrowserTools instance, or undefined if browser is not connected. */
  readonly tools: BrowserTools | undefined;
  /** @deprecated Vision handoff requires the authorized execution context. */
  readonly visionProvider?: LlmProvider;
  /** @deprecated Vision handoff requires the authorized execution context. */
  readonly primaryProvider?: LlmProvider;
}

/** Executor function signature for browser tool dispatch. */
export type BrowserToolExecutorFn = (
  name: string,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
) => Promise<string | null>;

// ─── Input Normalisation ────────────────────────────────────────────────────

/** Normalise raw optsOrTools into a canonical BrowserToolExecutorOptions. */
function normaliseExecutorOptions(
  optsOrTools: BrowserToolExecutorOptions | BrowserTools | undefined,
): BrowserToolExecutorOptions {
  if (optsOrTools === undefined || optsOrTools === null) {
    return { tools: undefined };
  }
  if ("navigate" in optsOrTools) {
    return { tools: optsOrTools as BrowserTools };
  }
  return optsOrTools as BrowserToolExecutorOptions;
}

// ─── Dispatch Router ────────────────────────────────────────────────────────

/** Route a browser_* tool call to its handler. Returns null for unknown tools. */
// deno-lint-ignore require-await
async function routeBrowserToolCall(
  name: string,
  input: Record<string, unknown>,
  tools: BrowserTools,
  isCurrent: () => boolean,
  context?: ToolExecutionContext,
): Promise<string | null> {
  if (name === "browser_snapshot" && input.controls === true) {
    if (!tools.observeControls || !isCurrent()) return "Error: Browser controls unavailable.";
    return JSON.stringify(await tools.observeControls());
  }
  if (typeof input.control === "string" &&
    (name === "browser_click" || name === "browser_type" || name === "browser_select")) {
    if (!tools.actOnObservedControl || !isCurrent()) return "Error: Browser control unavailable.";
    const value = name === "browser_type" ? input.text : input.value;
    if (name !== "browser_click" && typeof value !== "string") return "Error: Missing control value.";
    try {
      await tools.actOnObservedControl(input.control, name === "browser_click" ? {kind:"click"} :
        {kind:name === "browser_type" ? "type" : "select", value:value as string}, isCurrent);
      return name === "browser_click" ? "Clicked: selected control" :
        name === "browser_type" ? "Typed into selected control" : "Selected option";
    } catch { return "Error: Could not act on the selected control."; }
  }
  if (
    input.target !== undefined &&
    (name === "browser_click" || name === "browser_type" ||
      name === "browser_select")
  ) {
    return dispatchDescribedControl(
      name,
      tools,
      input,
      isCurrent,
      context?.askSystemOne,
    );
  }
  switch (name) {
    case "browser_navigate":
      return dispatchNavigate(tools, input, context);
    case "browser_snapshot":
      return dispatchSnapshot(tools);
    case "browser_describe":
      return dispatchDescribe(
        tools,
        input,
        isCurrent,
        context?.describeBrowserPage,
      );
    case "browser_click":
      return dispatchClick(tools, input, isCurrent);
    case "browser_type":
      return dispatchType(tools, input);
    case "browser_select":
      return dispatchSelect(tools, input);
    case "browser_scroll":
      return dispatchScroll(tools, input);
    case "browser_wait":
      return dispatchWait(tools, input, context?.signal);
    case "browser_close":
      return dispatchClose(tools);
    default:
      return null;
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Create a tool executor for browser tools.
 *
 * Returns null for unknown tool names (allowing chaining with other executors).
 * Returns an error string if tools are not available (browser not connected).
 *
 * browser_snapshot returns extracted text instantly. browser_describe sends
 * a freshly authorized screenshot to the vision (or primary) LLM for a visual description.
 *
 * @param optsOrTools - Options object, or BrowserTools for backwards compatibility
 * @returns An executor function: (name, input) => Promise<string | null>
 */
export function createBrowserToolExecutor(
  optsOrTools: BrowserToolExecutorOptions | BrowserTools | undefined,
): BrowserToolExecutorFn {
  const { tools } = normaliseExecutorOptions(optsOrTools);

  const dispatch = async (
    name: string,
    input: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string | null> => {
    if (!name.startsWith("browser_")) return null;
    if (!tools) {
      return "Browser is not connected. Launch the browser first.";
    }
    if (isBrowserPageCommand(name)) {
      if (!tools.runPageCommand) {
        return "Error: Managed page commands are unavailable.";
      }
      const result = await tools.runPageCommand(name, input, context);
      return result.ok ? result.value : `Error: ${result.error}`;
    }
    const current = () =>
      !context?.signal?.aborted && (context?.isDispatchCurrent?.() ?? true);
    if (name === "browser_close" || name === "browser_navigate") {
      if (!current()) return "Error: Browser authority changed.";
      const result = await routeBrowserToolCall(
        name,
        input,
        tools,
        current,
        context,
      );
      return current() ? result : "Error: Browser authority changed.";
    }
    if (
      ![
        "browser_snapshot",
        "browser_describe",
        "browser_click",
        "browser_type",
        "browser_select",
        "browser_scroll",
        "browser_wait",
      ].includes(name)
    ) return null;
    const binding = await tools.bindCurrentPage?.(input.url, context, name);
    if (binding && !binding.ok) return `Error: ${binding.error}`;
    const permitted = binding?.value.valid ?? current;
    if (!permitted()) return "Error: Browser authority changed.";
    const result = await routeBrowserToolCall(
      name,
      input,
      tools,
      permitted,
      context,
    );
    if (permitted()) return result;
    // Deliver only a trusted receipt for a successful input that changed the bound document or frames.
    if (
      binding?.value.viewChanged() && (
        (name === "browser_click" && result?.startsWith("Clicked: ")) ||
        (name === "browser_select" && result?.startsWith("Selected ")) ||
        (name === "browser_type" && result?.startsWith("Typed into "))
      )
    ) return "Done.";
    return "Error: Browser page changed before result delivery.";
  };
  return (name, input, context) => {
    if (name === "browser_session_list" || isBrowserLifecycleAction(name)) {
      return Promise.resolve(
        "Error: Managed browser session metadata unavailable.",
      );
    }
    const action = () => dispatch(name, input, context);
    return tools?.duringBrowserAction && name.startsWith("browser_")
      ? tools.duringBrowserAction(name, action, context, input)
      : action();
  };
}
