/** @module tools/browser/tools/page_console */

import type { CDPSession } from "puppeteer-core";
import { BrowserCommandRefused } from "./page_interactions.ts";

const levels = ["debug", "info", "warning", "error"] as const;
type Level = typeof levels[number];
interface Message {
  readonly level: Level;
  readonly text: string;
}
const maximumEntries = 32;
const maximumCharacters = 512;

/** Observe primitive console arguments from the default realm of one committed main document. */
export function observePageConsole(
  client: CDPSession,
  permits: (url: string) => boolean,
) {
  let url = "", origin = "", frameId = "";
  let contextId: number | undefined;
  let waitingForCommit = true;
  let restoredRealm:
    | { id: number; origin: string; frameId: string }
    | undefined;
  let version = 0;
  let messages: Message[] = [];
  function clear() {
    version++;
    messages = [];
  }
  function resetRealm() {
    contextId = undefined;
    clear();
  }
  client.on("Inspector.targetCrashed", () => {
    resetRealm();
    restoredRealm = undefined;
    waitingForCommit = true;
    frameId = url = origin = "";
  });
  function matchesOrigin(realmOrigin: string) {
    return /^https?:\/\//.test(url) && URL.canParse(url) &&
      origin === new URL(url).origin && realmOrigin === origin;
  }
  client.on("Page.frameNavigated", ({ frame, type }) => {
    if (frame.parentId) return;
    resetRealm();
    frameId = frame.id;
    url = frame.url + (frame.urlFragment ?? "");
    origin = frame.securityOrigin;
    // During history restoration Chromium can announce the returning realm
    // before the committed document. Release no messages in that interval.
    if (
      type === "BackForwardCacheRestore" && waitingForCommit &&
      restoredRealm?.frameId === frameId && matchesOrigin(restoredRealm.origin)
    ) {
      contextId = restoredRealm.id;
    }
    restoredRealm = undefined;
    waitingForCommit = false;
  });
  client.on("Page.navigatedWithinDocument", (event) => {
    if (event.frameId !== frameId) return;
    url = event.url;
    clear();
  });
  client.on("Runtime.executionContextsCleared", () => {
    resetRealm();
    restoredRealm = undefined;
    waitingForCommit = true;
  });
  client.on("Runtime.executionContextDestroyed", (event) => {
    if (event.executionContextId === contextId) resetRealm();
    if (event.executionContextId === restoredRealm?.id) {
      restoredRealm = undefined;
    }
  });
  client.on("Runtime.executionContextCreated", ({ context }) => {
    const frame = context.auxData?.frameId;
    if (
      typeof frame !== "string" || frame !== frameId ||
      context.auxData?.isDefault !== true || context.auxData?.type !== "default"
    ) return;
    resetRealm();
    if (waitingForCommit) {
      restoredRealm = {
        id: context.id,
        origin: context.origin,
        frameId: frame,
      };
    } else if (matchesOrigin(context.origin)) contextId = context.id;
  });
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  client.on("Runtime.consoleAPICalled", (event) => {
    if (
      contextId === undefined || event.executionContextId !== contextId ||
      !permits(url)
    ) return;
    if (event.type === "clear") return clear();
    const level: Level = event.type === "warning"
      ? "warning"
      : ["error", "assert"].includes(event.type)
      ? "error"
      : ["debug", "trace"].includes(event.type)
      ? "debug"
      : "info";
    let text = "";
    // Remote object previews, stack frames and handles can carry data from other
    // contexts. Only primitive values are displayed; no page code is evaluated.
    for (const argument of event.args.slice(0, 16)) {
      const value = argument.value;
      const part = typeof value === "string"
        ? value
        : typeof value === "boolean" || typeof value === "number"
        ? String(value)
        : argument.subtype === "null"
        ? "null"
        : "[" + argument.type + "]";
      if (text.length) text += " ";
      text += part.slice(0, maximumCharacters - text.length);
      if (text.length >= maximumCharacters) break;
    }
    if (messages.length === maximumEntries) messages.shift();
    // Detach the prefix from potentially very large strings in the CDP event.
    messages.push({ level, text: decoder.decode(encoder.encode(text)) });
  });
  function read(expectedUrl: string, minimum: unknown) {
    const level = minimum ?? "info";
    if (!levels.some((entry) => entry === level)) {
      throw new BrowserCommandRefused("Invalid minimum console level.");
    }
    const epoch = version;
    const current = () =>
      !client.detached && version === epoch &&
      contextId !== undefined && url === expectedUrl && permits(url);
    if (!current()) {
      throw new BrowserCommandRefused(
        "The selected console document is unavailable.",
      );
    }
    const rank = levels.indexOf(level as Level);
    return {
      current,
      value: JSON.stringify({
        messages: messages.filter((m) => levels.indexOf(m.level) >= rank),
      }),
    };
  }
  return { read, clear };
}
