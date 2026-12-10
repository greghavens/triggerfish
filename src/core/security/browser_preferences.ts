/** @module core/security/browser_preferences */

/** Finite UI settings that can be read from or written to managed browser state. */
export const BROWSER_PREFERENCES = {
  theme: ["light", "dark", "system"],
  language: ["de", "en", "es", "fr", "it", "ja", "ko", "pt", "zh"],
} as const;
export type BrowserPreferenceKey = keyof typeof BROWSER_PREFERENCES;

export function isBrowserPreferenceKey(
  key: unknown,
): key is BrowserPreferenceKey {
  return typeof key === "string" && Object.hasOwn(BROWSER_PREFERENCES, key);
}
export function isBrowserPreferenceValue(
  key: BrowserPreferenceKey,
  value: unknown,
): value is string {
  return typeof value === "string" &&
    BROWSER_PREFERENCES[key].some((allowed) => allowed === value);
}

export const BROWSER_STORAGE_COMMANDS = {
  browser_localstorage_get: "read",
  browser_localstorage_list: "read",
  browser_localstorage_set: "write",
  browser_localstorage_delete: "write",
  browser_localstorage_clear: "write",
  browser_sessionstorage_get: "read",
  browser_sessionstorage_list: "read",
  browser_sessionstorage_set: "write",
  browser_sessionstorage_delete: "write",
  browser_sessionstorage_clear: "write",
} as const;
export type BrowserStorageCommand = keyof typeof BROWSER_STORAGE_COMMANDS;
export function isBrowserStorageCommand(
  name: string,
): name is BrowserStorageCommand {
  return Object.hasOwn(BROWSER_STORAGE_COMMANDS, name);
}
/** Browser-profile state requires the selected document and a live persisted profile watermark. */
export function needsBrowserProfileAuthority(name: string): boolean {
  return isBrowserStorageCommand(name) || name.startsWith("browser_cookie_") ||
    name === "browser_state_save" || name === "browser_state_load" ||
    name === "browser_eval" || name === "browser_run_code";
}
