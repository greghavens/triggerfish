/// <reference lib="dom" />
/** @module tools/browser/tools/page_preferences */

import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import {
  BROWSER_PREFERENCES,
  type BrowserStorageCommand,
  isBrowserPreferenceKey,
  isBrowserPreferenceValue,
} from "../../../core/security/browser_preferences.ts";
import { BrowserCommandRefused, frameClient } from "./page_interactions.ts";

const refuse = () =>
  new BrowserCommandRefused(
    "The selected document or storage operation is unavailable.",
  );
const receipt = "Done.";

/** Keep the JS object bound to this top-level document; never enumerate origin storage. */
export function accessStorage(
  this: Document,
  url: string,
  local: boolean,
  operation: string,
  key: string,
  value: string,
  prefs: Record<string, readonly string[]>,
) {
  const view = this.defaultView;
  if (
    !view || this !== document || view !== view.top || view.document !== this ||
    location.href !== url || globalThis.origin !== new URL(url).origin
  ) return null;
  const storage = local ? view.localStorage : view.sessionStorage;
  if (operation === "clear") {
    storage.clear();
    return true;
  }
  if (operation === "delete") {
    storage.removeItem(key);
    return true;
  }
  if (operation === "set") {
    if (!Object.hasOwn(prefs, key) || !prefs[key].includes(value)) return null;
    storage.setItem(key, value);
    return true;
  }
  const values: Record<string, string> = {};
  for (const [k, allowed] of Object.entries(prefs)) {
    if (operation === "get" && k !== key) continue;
    const item = storage.getItem(k);
    if (item !== null && allowed.includes(item)) values[k] = item;
  }
  return values;
}

export async function runBrowserStorage(
  name: BrowserStorageCommand,
  args: Record<string, unknown>,
  page: Page,
  url: string,
  context: ToolExecutionContext | undefined,
  check: () => void,
) {
  const [, area, operation] = name.split("_");
  const read = operation === "list" || operation === "get";
  const hasKey = ["get", "set", "delete"].includes(operation);
  const key = hasKey ? args.key : "";
  const value = operation === "set" ? args.value : "";
  if (
    Object.keys(args).some((k) =>
      k !== "url" && !(hasKey && k === "key") &&
      !(operation === "set" && k === "value")
    ) ||
    typeof key !== "string" || typeof value !== "string" ||
    (operation === "delete"
      ? !key.length || key.length > 128 || !key.isWellFormed() ||
        /[\p{Cc}\p{Cf}]/u.test(key)
      : hasKey && !isBrowserPreferenceKey(key)) ||
    (operation === "set" &&
      !(isBrowserPreferenceKey(key) && isBrowserPreferenceValue(key, value))) ||
    !context?.reauthorizeBrowserProfile ||
    (!read && !context?.afterApprovedResponse)
  ) throw refuse();
  const client = frameClient(page.mainFrame());
  const origin = new URL(url).origin;
  const boundFrame = async () => {
    check();
    const { frameTree: { frame } } = await client.send("Page.getFrameTree");
    if (
      frame.parentId || frame.securityOrigin !== origin ||
      frame.url + (frame.urlFragment ?? "") !== url || !frame.loaderId
    ) throw refuse();
    const { storageKey } = await client.send("Storage.getStorageKeyForFrame", {
      frameId: frame.id,
    });
    if (storageKey !== origin && storageKey !== origin + "/") throw refuse();
    check();
    return frame;
  };
  const initial = await boundFrame();
  const { root } = await client.send("DOM.getDocument", { depth: 0 });
  const perform = async () => {
    const frame = await boundFrame();
    if (
      frame.id !== initial.id || frame.loaderId !== initial.loaderId ||
      frameClient(page.mainFrame()) !== client
    ) throw refuse();
    const { executionContextId } = await client.send(
      "Page.createIsolatedWorld",
      { frameId: frame.id, worldName: "triggerfish-managed-storage" },
    );
    const objectGroup = crypto.randomUUID();
    try {
      const { object } = await client.send("DOM.resolveNode", {
        backendNodeId: root.backendNodeId,
        executionContextId,
        objectGroup,
      });
      if (!object.objectId || !await context.reauthorizeBrowserProfile!()) {
        throw refuse();
      }
      check();
      const { result, exceptionDetails } = await client.send(
        "Runtime.callFunctionOn",
        {
          objectId: object.objectId,
          functionDeclaration: accessStorage.toString(),
          arguments: [
            url,
            area === "localstorage",
            operation,
            key,
            value,
            BROWSER_PREFERENCES,
          ].map((value) => ({ value })),
          returnByValue: true,
        },
      );
      check();
      if (
        exceptionDetails || !result.value ||
        (read ? typeof result.value !== "object" : result.value !== true)
      ) throw refuse();
      return result.value;
    } finally {
      await client.send("Runtime.releaseObjectGroup", { objectGroup }).catch(
        () => {},
      );
    }
  };
  if (read) {
    const values = await perform() as Record<string, unknown>;
    const preferences = Object.fromEntries(
      Object.entries(values).filter(([k, v]) =>
        isBrowserPreferenceKey(k) && isBrowserPreferenceValue(k, v) &&
        (operation !== "get" || k === key)
      ),
    );
    return JSON.stringify({ preferences });
  }
  context!.afterApprovedResponse!(async (text) => {
    if (text !== receipt) throw refuse();
    await perform();
  });
  return receipt;
}
