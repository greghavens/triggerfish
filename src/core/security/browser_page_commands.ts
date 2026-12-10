/** @module core/security/browser_page_commands */

import { BROWSER_COOKIE_COMMANDS } from "./browser_cookie_preferences.ts";
import {
  BROWSER_STORAGE_COMMANDS,
  needsBrowserProfileAuthority,
} from "./browser_preferences.ts";

/** Managed-page commands with an explicit URL bound into their policy input. */
export const BROWSER_PAGE_COMMANDS = {
  browser_tab_new: "write",
  browser_tab_list: "read",
  browser_tab_select: "read",
  browser_tab_close: "write",
  browser_dialog_accept: "write",
  browser_dialog_dismiss: "write",
  browser_check: "write",
  browser_uncheck: "write",
  browser_dblclick: "write",
  browser_hover: "write",
  browser_drag: "write",
  browser_drop: "write",
  browser_upload: "write",
  browser_fill: "write",
  browser_press: "write",
  browser_keydown: "write",
  browser_keyup: "write",
  browser_mousedown: "write",
  browser_mousemove: "write",
  browser_mouseup: "write",
  browser_mousewheel: "write",
  browser_reload: "write",
  browser_resume: "write",
  browser_go_back: "write",
  browser_go_forward: "write",
  browser_resize: "write",
  browser_highlight: "write",
  browser_eval: "read",
  browser_run_code: "read",
  browser_state_save: "read",
  browser_state_load: "write",
  ...BROWSER_COOKIE_COMMANDS,
  ...BROWSER_STORAGE_COMMANDS,
  browser_find: "read",
  browser_console: "read",
  browser_requests: "read",
  browser_route: "write",
  browser_route_list: "read",
  browser_unroute: "write",
  browser_request: "read",
  browser_tracing_start: "write",
  browser_tracing_stop: "read",
  browser_generate_locator: "read",
  browser_pdf: "read",
  browser_screenshot: "read",
  browser_show_annotate: "read",
  browser_video_start: "read",
  browser_video_stop: "read",
  browser_video_chapter: "write",
  browser_video_show_actions: "write",
  browser_video_hide_actions: "write",
} as const;

export type BrowserPageCommand = keyof typeof BROWSER_PAGE_COMMANDS;

export function isBrowserPageCommand(name: string): name is BrowserPageCommand {
  return Object.hasOwn(BROWSER_PAGE_COMMANDS, name);
}

export function requiresLiveBrowserSession(
  name: string,
  input?: Record<string, unknown>,
): boolean {
  return needsBrowserProfileAuthority(name) || name === "browser_upload" ||
    name === "browser_highlight" ||
    (name === "browser_drop" && !!input &&
      ("path" in input || "paths" in input)) ||
    name.startsWith("browser_video_") || name.startsWith("browser_tracing_") ||
    name === "browser_show_annotate" || name === "browser_route" ||
    name === "browser_route_list" || name === "browser_unroute" ||
    isBrowserLifecycleAction(name);
}

export const BROWSER_LIFECYCLE_ACTIONS = [
  "browser_attach",
  "browser_detach",
  "browser_kill_all",
  "browser_delete_data",
] as const;
export function isBrowserLifecycleAction(name: string): boolean {
  return BROWSER_LIFECYCLE_ACTIONS.some((entry) => entry === name);
}
