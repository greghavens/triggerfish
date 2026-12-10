/** @module core/security/browser_cookie_preferences */

/** Owner-visible operations over explicitly supported browser preference cookies. */
export const BROWSER_COOKIE_COMMANDS = {
  browser_cookie_get: "read",
  browser_cookie_list: "read",
  browser_cookie_set: "write",
  browser_cookie_delete: "write",
  browser_cookie_clear: "write",
} as const;
export type BrowserCookieCommand = keyof typeof BROWSER_COOKIE_COMMANDS;
export function isBrowserCookieCommand(
  name: string,
): name is BrowserCookieCommand {
  return Object.hasOwn(BROWSER_COOKIE_COMMANDS, name);
}
