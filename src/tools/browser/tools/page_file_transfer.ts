/// <reference lib="dom" />
/** @module tools/browser/tools/page_file_transfer */

import type { ElementHandle, Frame, JSHandle, Page } from "puppeteer-core";
import { isSimpleBrowserSelector } from "../../../core/security/browser_projections.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { BrowserCommandRefused, textArgument } from "./page_interactions.ts";

const receipt = "Done.";
const refused = () =>
  new BrowserCommandRefused("The authorized file transfer could not complete.");

/** Chromium's pinned Puppeteer frame exposes its isolated execution realm at runtime. */
function isolated(frame: Frame) {
  if (
    !("isolatedRealm" in frame) || typeof frame.isolatedRealm !== "function"
  ) throw refused();
  return frame.isolatedRealm() as {
    evaluateHandle: (
      selector: (css: string) => Element | null,
      css: string,
    ) => Promise<JSHandle<Element | null>>;
  };
}

export async function stagePageFileTransfer(
  page: Page,
  upload: boolean,
  input: Record<string, unknown>,
  url: string,
  context: ToolExecutionContext | undefined,
  check: () => void,
) {
  const paths = typeof input.path === "string" && input.paths === undefined
    ? [input.path]
    : Array.isArray(input.paths) && input.path === undefined
    ? input.paths
    : undefined;
  if (
    !paths?.length || paths.length > 8 ||
    !paths.every((path) => typeof path === "string") ||
    input.text !== undefined || !context?.prepareBrowserFiles ||
    !context.isBrowserSessionCurrent?.() ||
    !context.reauthorizeBrowserProfile || !context.afterApprovedResponse
  ) throw refused();
  const selector = textArgument(input, "selector");
  if (
    !isSimpleBrowserSelector(selector) &&
    !(upload && selector === "input[type=file]")
  ) throw refused();
  const frame = page.mainFrame();
  // Select through Chromium's isolated world, where site code cannot replace
  // querySelector, File, DataTransfer or dispatchEvent and capture the arguments early.
  async function target() {
    check();
    const handle = await isolated(frame).evaluateHandle(
      (css) => document.querySelector(css),
      selector,
    );
    const element = handle.asElement();
    if (!element) {
      await handle.dispose();
      throw refused();
    }
    return element as ElementHandle<Element>;
  }
  const element = await target();
  let id: number;
  try {
    id = await element.backendNodeId();
  } finally {
    await element.dispose();
  }
  check();
  const source = await context.prepareBrowserFiles(paths, url);
  check();
  if (!source.current()) throw refused();
  context.afterApprovedResponse(async (approvedText) => {
    if (approvedText !== receipt) throw refused();
    check();
    const selected = await target();
    try {
      if (await selected.backendNodeId() !== id) throw refused();
      if (!upload) {
        const ready = await selected.evaluate(
          (el, expected, css) => {
            for (const type of ["dragenter", "dragover"]) {
              if (
                location.href !== expected || el.ownerDocument !== document ||
                !el.isConnected ||
                document.querySelector(css) !== el ||
                globalThis.origin !== new URL(expected).origin
              ) return false;
              el.dispatchEvent(
                new DragEvent(type, {
                  bubbles: true,
                  cancelable: true,
                  dataTransfer: new DataTransfer(),
                }),
              );
            }
            return true;
          },
          url,
          selector,
        );
        if (!ready) throw refused();
      }
      check();
      if (
        !await source.authorize() ||
        !await context.reauthorizeBrowserProfile!() ||
        !context.isBrowserSessionCurrent?.()
      ) {
        throw refused();
      }
      check();
      if (!source.current()) throw refused();
      const done = await selected.evaluate(
        (el, expected, css, isUpload, files) => {
          function bound() {
            const form = el instanceof HTMLInputElement
              ? el.form
              : el.closest("form");
            return location.href === expected &&
              globalThis.origin === new URL(expected).origin &&
              el.ownerDocument === document && el.isConnected &&
              document.querySelector(css) === el &&
              !["IFRAME", "FRAME", "OBJECT", "EMBED"].includes(el.tagName) &&
              (!form ||
                new URL(form.action || location.href).origin ===
                  globalThis.origin) &&
              (!isUpload ||
                (el instanceof HTMLInputElement && el.type === "file" &&
                  !el.matches(":disabled") && !el.webkitdirectory &&
                  (files.length === 1 || el.multiple)));
          }
          if (!bound()) return false;
          const data = new DataTransfer();
          for (const file of files) {
            const bytes = Uint8Array.from(
              atob(file.base64),
              (c) => c.charCodeAt(0),
            );
            data.items.add(new File([bytes], file.name));
          }
          if (isUpload) {
            (el as HTMLInputElement).files = data.files;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            if (!bound()) return true;
            el.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            el.dispatchEvent(
              new DragEvent("drop", {
                bubbles: true,
                cancelable: true,
                dataTransfer: data,
              }),
            );
          }
          return true;
        },
        url,
        selector,
        upload,
        source.files,
      );
      if (!done) throw refused();
    } finally {
      await selected.dispose();
    }
  });
  return receipt;
}
