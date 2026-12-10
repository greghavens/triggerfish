/// <reference lib="dom" />
/** @module tools/browser/tools/page_cookie_preferences */

import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import type { BrowserCookieCommand } from "../../../core/security/browser_cookie_preferences.ts";
import {
  BROWSER_PREFERENCES,
  isBrowserPreferenceKey,
  isBrowserPreferenceValue,
} from "../../../core/security/browser_preferences.ts";
import { BrowserCommandRefused } from "./page_interactions.ts";
import { bindPreferenceDocument } from "./preference_document.ts";

const denied = () =>
  new BrowserCommandRefused(
    "The managed preference cookie operation is unavailable.",
  );
const receipt = "Done.";

/** This fixed function executes in an isolated world. Only finite, validated values leave Chromium. */
export async function cookieAccess(
  this: Document,
  url: string,
  op: string,
  managed: boolean,
  key: string,
  value: string,
  choices: readonly string[],
) {
  function bound(doc: Document) {
    const view = doc.defaultView;
    return !!view && doc === document && view === view.top &&
      view.document === doc && location.href === url &&
      location.protocol === "https:" &&
      globalThis.origin === new URL(url).origin;
  }
  if (!bound(this) || !("cookieStore" in globalThis)) return null;
  const name = managed
    ? "__Host-triggerfish-" + (location.port ? location.port + "-" : "") + key
    : key;
  if (op === "read") {
    const found = await globalThis.cookieStore.getAll({ name });
    if (!bound(this)) return null;
    if (!found.length) return { state: "absent" };
    // Chromium exposes these extra cookie attributes on exact-name Cookie Store results.
    const c = found[0] as CookieListItem & {
      domain?: unknown;
      path?: unknown;
      secure?: unknown;
      partitioned?: unknown;
      sameSite?: unknown;
      expires?: unknown;
    };
    if (
      found.length !== 1 || c.name !== name || c.domain !== null ||
      c.path !== "/" || c.secure !== true ||
      c.partitioned !== false || typeof c.value !== "string" ||
      !choices.includes(c.value) ||
      (managed && (c.sameSite !== "strict" || c.expires !== null))
    ) {
      return { state: "ineligible" };
    }
    return { state: "present", value: c.value };
  }
  if (!managed) return null;
  if (op === "set" && choices.includes(value)) {
    await globalThis.cookieStore.set({
      name,
      value,
      path: "/",
      sameSite: "strict",
      partitioned: false,
    });
  } else if (op === "delete") {
    await globalThis.cookieStore.delete({
      name,
      path: "/",
      partitioned: false,
    });
  } else return null;
  return bound(this) ? true : null;
}

export async function runCookiePreference(
  name: BrowserCookieCommand,
  input: Record<string, unknown>,
  page: Page,
  url: string,
  context: ToolExecutionContext | undefined,
  check: () => void,
) {
  const op = name.slice("browser_cookie_".length);
  const read = op === "get" || op === "list";
  const all = op === "list" || op === "clear";
  const managed = input.source !== "site";
  if (
    new URL(url).protocol !== "https:" ||
    (input.source !== undefined &&
      (!read || !["managed", "site"].includes(String(input.source)))) ||
    (!all && !isBrowserPreferenceKey(input.key)) ||
    (op === "set" &&
      (!isBrowserPreferenceKey(input.key) ||
        !isBrowserPreferenceValue(input.key, input.value))) ||
    (!read && !context?.afterApprovedResponse)
  ) throw denied();
  const keys = all
    ? Object.keys(BROWSER_PREFERENCES).filter(isBrowserPreferenceKey)
    : [input.key].filter(isBrowserPreferenceKey);
  const doc = await bindPreferenceDocument(page, url, context, check);
  async function perform() {
    async function call(action: string, key: keyof typeof BROWSER_PREFERENCES) {
      return await doc.call(cookieAccess.toString(), [
        url,
        action,
        managed,
        key,
        input.value ?? "",
        BROWSER_PREFERENCES[key],
      ]);
    }
    const preferences: Record<string, string> = {};
    for (const key of keys) {
      const result = await call("read", key) as {
        state?: unknown;
        value?: unknown;
      };
      if (
        result.state === "present" &&
        isBrowserPreferenceValue(key, result.value)
      ) preferences[key] = result.value;
      else if (
        result.state !== "absent" && (result.state !== "ineligible" || !read)
      ) throw denied();
    }
    if (read) {
      return JSON.stringify({
        source: managed ? "managed" : "site",
        preferences,
      });
    }
    for (const key of keys) {
      if (op !== "set" && !(key in preferences)) continue;
      if (await call(op === "clear" ? "delete" : op, key) !== true) {
        throw denied();
      }
      const after = await call("read", key);
      if (
        op === "set"
          ? after?.state !== "present" || after.value !== input.value
          : after?.state !== "absent"
      ) throw denied();
    }
    return receipt;
  }
  if (read) return await perform();
  context!.afterApprovedResponse!(async (text) => {
    if (text !== receipt) throw denied();
    await perform();
  });
  return receipt;
}
