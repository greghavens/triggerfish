/** @module tools/browser/tools/frame_authority */

import type { Frame, Page } from "puppeteer-core";
import { BrowserCommandRefused, frameClient } from "./page_interactions.ts";

export type FrameScope = "main" | "rendered" | "targeted" | "input";

export function commandFrameScope(name: string): FrameScope {
  switch (name) {
    case "browser_describe":
    case "browser_pdf":
    case "browser_screenshot":
      return "rendered";
    case "browser_click":
    case "browser_dblclick":
    case "browser_hover":
    case "browser_check":
    case "browser_uncheck":
    case "browser_dialog_trigger":
      return "targeted";
    case "browser_show_annotate":
    case "browser_video_start":
    case "browser_video_stop":
    case "browser_video_chapter":
    case "browser_video_show_actions":
    case "browser_video_hide_actions":
    case "browser_eval":
    case "browser_run_code":
    case "browser_console":
    case "browser_resume":
    case "browser_upload":
    case "browser_drag":
    case "browser_type":
    case "browser_press":
    case "browser_keydown":
    case "browser_keyup":
    case "browser_mousemove":
    case "browser_mouseup":
    case "browser_mousedown":
    case "browser_mousewheel":
      return "input";
    default:
      return "main";
  }
}

function refused(): never {
  throw new BrowserCommandRefused(
    "An embedded document is outside this operation's authority.",
  );
}

// Chromium supplies the committed origin. A blank URL alone does not prove that
// the child inherited its embedding document's authority (e.g. sandboxed srcdoc).
async function committedOrigin(frame: Frame) {
  const parent = frame.parentFrame();
  const owner = await frame.frameElement();
  if (!parent || !owner) return refused();
  try {
    const { node } = await frameClient(parent).send("DOM.describeNode", {
      backendNodeId: await owner.backendNodeId(),
    });
    if (!node.frameId) return refused();
    // Chromium's frame tree reports "://" for inherited documents. A CDP
    // storage key carries the effective origin, including for srcdoc. Opaque
    // documents have no usable HTTP(S) storage-key origin.
    const { storageKey } = await frameClient(frame).send(
      "Storage.getStorageKeyForFrame",
      { frameId: node.frameId },
    );
    const origin = storageKey.split("^", 1)[0];
    if (!/^https?:\/\//i.test(origin) || !URL.canParse(origin)) {
      return refused();
    }
    return new URL(origin).origin;
  } finally {
    await owner.dispose();
  }
}

export async function bindFrameSources(
  page: Page,
  mainUrl: string,
  scope: FrameScope,
  authorize: (url: string) => Promise<void>,
) {
  const sources = new Set([mainUrl]);
  if (scope === "main") return sources;
  const resolved = new Map<Frame, Promise<string>>();
  const main = page.mainFrame();
  function resolve(frame: Frame): Promise<string> {
    const cached = resolved.get(frame);
    if (cached) return cached;
    const result = (async () => {
      if (frame === main) return mainUrl;
      const url = frame.url();
      if (/^https?:\/\//i.test(url)) {
        const parsed = new URL(url);
        if (
          parsed.username || parsed.password ||
          await committedOrigin(frame) !== parsed.origin
        ) return refused();
        return parsed.href;
      }
      const parent = frame.parentFrame();
      if (!parent || (url !== "about:blank" && url !== "about:srcdoc")) {
        return refused();
      }
      const source = await resolve(parent);
      if (await committedOrigin(frame) !== new URL(source).origin) {
        return refused();
      }
      return source;
    })();
    resolved.set(frame, result);
    return result;
  }
  for (const frame of page.frames()) {
    const source = await resolve(frame);
    if (
      scope === "input" && new URL(source).origin !== new URL(mainUrl).origin
    ) {
      return refused();
    }
    sources.add(source);
  }
  for (const source of sources) {
    if (source !== mainUrl) await authorize(source);
  }
  return sources;
}
