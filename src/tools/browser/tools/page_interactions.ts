/// <reference lib="dom" />
/** @module tools/browser/tools/page_interactions */

import type {
  CDPSession,
  ElementHandle,
  Frame,
  KeyInput,
  MouseButton,
  Page,
} from "puppeteer-core";
import {
  captureViewportRegion,
  findVisibleLines,
  suggestedFilename,
} from "./visible_output.ts";
import type { BrowserPageCommand } from "../../../core/security/browser_page_commands.ts";
import { highlightPage } from "./page_projections.ts";
import { encodeBufferToBase64 } from "./tools_page.ts";

export class BrowserCommandRefused extends Error {}
export class ViewportTooLarge extends BrowserCommandRefused {}

/** Chromium CDP frames expose their own connection, including out-of-process children. */
export function frameClient(frame: Frame): CDPSession {
  if (
    !("client" in frame) || !frame.client || typeof frame.client !== "object" ||
    !("send" in frame.client) || typeof frame.client.send !== "function"
  ) {
    throw new BrowserCommandRefused("Chromium frame authority is unavailable.");
  }
  return frame.client as CDPSession;
}

export function textArgument(
  input: Record<string, unknown>,
  key: string,
  max = 4096,
): string {
  const value = input[key];
  if (typeof value !== "string" || value.length > max) {
    throw new BrowserCommandRefused(`Invalid ${key}.`);
  }
  return value;
}

function numberArgument(
  input: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number {
  const value = input[key];
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < min ||
    value > max
  ) {
    throw new BrowserCommandRefused(`Invalid ${key}.`);
  }
  return value;
}

/** A selector is a data argument to a fixed function in the main document. */
export async function pageElement(
  page: Page,
  selector: string,
): Promise<ElementHandle<Element>> {
  const handle = await page.evaluateHandle(
    (css: string) => document.querySelector(css),
    selector,
  );
  const element = handle.asElement();
  if (element) return element as ElementHandle<Element>;
  await handle.dispose();
  throw new BrowserCommandRefused("The page element was not found.");
}

/** Verify the browser's actual hit-test document before dispatching native input. */
export async function mainElementPoint(
  page: Page,
  element: ElementHandle<Element>,
) {
  await element.scrollIntoView();
  const point = await element.clickablePoint();
  const client = frameClient(page.mainFrame());
  const { frameTree } = await client.send("Page.getFrameTree");
  const { frameId, backendNodeId } = await client.send(
    "DOM.getNodeForLocation",
    {
      x: Math.floor(point.x),
      y: Math.floor(point.y),
    },
  );
  const { node } = await client.send("DOM.describeNode", { backendNodeId });
  if (
    frameId !== frameTree.frame.id ||
    ["iframe", "frame", "object", "embed"].includes(node.localName)
  ) {
    throw new BrowserCommandRefused(
      "The foreground target is outside the main document.",
    );
  }
  const targetId = await element.backendNodeId();
  if (targetId !== backendNodeId) {
    // Walk the hit node's ancestors in a Chromium-owned world. Page scripts
    // cannot substitute DOM prototypes to make a covering element look trusted.
    const { executionContextId } = await client.send(
      "Page.createIsolatedWorld",
      {
        frameId,
        worldName: "triggerfish-hit-testing",
      },
    );
    const objectGroup = crypto.randomUUID();
    try {
      const resolve = (id: number) =>
        client.send("DOM.resolveNode", {
          backendNodeId: id,
          executionContextId,
          objectGroup,
        });
      const target = (await resolve(targetId)).object.objectId;
      const hit = (await resolve(backendNodeId)).object.objectId;
      if (!target || !hit) {
        throw new BrowserCommandRefused("The foreground element changed.");
      }
      const { result } = await client.send("Runtime.callFunctionOn", {
        objectId: target,
        functionDeclaration:
          "function(hit) { for (let n = hit; n; n = n.parentNode || n.host) { if (n === this) return true; } return false; }",
        arguments: [{ objectId: hit }],
        returnByValue: true,
      });
      if (result.value !== true) {
        throw new BrowserCommandRefused("The foreground element changed.");
      }
    } finally {
      await client.send("Runtime.releaseObjectGroup", { objectGroup });
    }
  }
  return { x: Math.floor(point.x), y: Math.floor(point.y) };
}

export async function clickMainElement(
  page: Page,
  element: ElementHandle<Element>,
  check: () => void,
  count = 1,
) {
  const { x, y } = await mainElementPoint(page, element);
  check();
  await page.mouse.click(x, y, { clickCount: count });
}

const navigationKeys = new Set([
  "Shift",
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "Space",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
const maxCaptureBytes = 4 * 1024 * 1024;
export async function captureViewport(
  page: Page,
  check: () => void,
): Promise<Uint8Array> {
  check();
  const bytes = await page.screenshot({ type: "png", fullPage: false });
  check();
  if (bytes.byteLength > maxCaptureBytes) {
    throw new ViewportTooLarge("Screenshot exceeds the output limit.");
  }
  return bytes;
}

async function capture(
  page: Page,
  pdf: boolean,
  input: Record<string, unknown>,
  check: () => void,
): Promise<string> {
  const filename = suggestedFilename(input, pdf ? "pdf" : "png");
  let bytes: Uint8Array;
  if (pdf) {
    const stream = await page.createPDFStream({ timeout: 15000 });
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        check();
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        if (length > maxCaptureBytes) {
          throw new BrowserCommandRefused("PDF exceeds the output limit.");
        }
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  } else {
    bytes = input.selector !== undefined || input.hires !== undefined
      ? await captureViewportRegion(page, input, check, maxCaptureBytes)
      : await captureViewport(page, check);
  }
  check();
  return JSON.stringify({
    ...filename,
    mimeType: pdf ? "application/pdf" : "image/png",
    encoding: "base64",
    byteLength: bytes.byteLength,
    data: encodeBufferToBase64(bytes),
  });
}

async function elementCommand(
  name: BrowserPageCommand,
  input: Record<string, unknown>,
  page: Page,
  check: () => void,
  viewChanged: () => boolean,
): Promise<string> {
  const element = await pageElement(
    page,
    textArgument(input, name === "browser_drag" ? "source" : "selector"),
  );
  try {
    check();
    switch (name) {
      case "browser_check":
      case "browser_uncheck": {
        const state = await element.evaluate((el) =>
          el instanceof HTMLInputElement && el.type === "checkbox" &&
            !el.disabled
            ? el.checked
            : null
        );
        if (state === null) {
          throw new BrowserCommandRefused("An enabled checkbox is required.");
        }
        const expected = name === "browser_check";
        if (state !== expected) {
          check();
          await clickMainElement(page, element, check);
          if (viewChanged()) return "Done.";
          check();
          let reached: boolean;
          try {
            reached = await element.evaluate(
              (el, desired) =>
                el instanceof HTMLInputElement && el.checked === desired,
              expected,
            );
          } catch (error) {
            if (viewChanged()) return "Done.";
            throw error;
          }
          if (!reached && !viewChanged()) {
            throw new BrowserCommandRefused(
              "The requested checkbox state was not reached.",
            );
          }
        }
        break;
      }
      case "browser_dblclick":
        await clickMainElement(page, element, check, 2);
        break;
      case "browser_hover": {
        const { x, y } = await mainElementPoint(page, element);
        check();
        await page.mouse.move(x, y);
        break;
      }
      case "browser_drag": {
        const target = await pageElement(page, textArgument(input, "target"));
        try {
          check();
          await target.drop(element);
        } finally {
          await target.dispose();
        }
        break;
      }
      case "browser_drop": {
        await element.evaluate((el, text) => {
          const dataTransfer = new DataTransfer();
          dataTransfer.setData("text/plain", text);
          for (const type of ["dragenter", "dragover", "drop"]) {
            el.dispatchEvent(
              new DragEvent(type, {
                bubbles: true,
                cancelable: true,
                dataTransfer,
              }),
            );
          }
        }, textArgument(input, "text", 65536));
        break;
      }
      case "browser_fill": {
        if (input.submit !== undefined && typeof input.submit !== "boolean") {
          throw new BrowserCommandRefused("Invalid submit setting.");
        }
        const filled = await element.evaluate((el, value) => {
          if (
            !(el instanceof HTMLTextAreaElement ||
              (el instanceof HTMLInputElement &&
                ["text", "email", "search", "tel", "url", "password", "number"]
                  .includes(el.type))) || el.disabled || el.readOnly
          ) return false;
          el.focus();
          el.value = value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }, textArgument(input, "text", 65536));
        if (!filled) {
          throw new BrowserCommandRefused(
            "An editable text control is required.",
          );
        }
        if (input.submit) {
          check();
          if (
            !await element.evaluate((el) =>
              el.isConnected && el === document.activeElement
            )
          ) {
            throw new BrowserCommandRefused("The filled control lost focus.");
          }
          check();
          await page.keyboard.press("Enter");
        }
        break;
      }
      case "browser_generate_locator": {
        const css = await element.evaluate((el) => {
          if (
            el.id &&
            document.querySelectorAll("#" + CSS.escape(el.id)).length === 1
          ) return "#" + CSS.escape(el.id);
          const parts: string[] = [];
          for (let node: Element | null = el; node; node = node.parentElement) {
            let index = 1;
            for (
              let prev = node.previousElementSibling;
              prev;
              prev = prev.previousElementSibling
            ) index++;
            parts.unshift(
              CSS.escape(node.localName) + ":nth-child(" + index + ")",
            );
          }
          return parts.join(" > ");
        });
        if (css.length > 4096) {
          throw new BrowserCommandRefused(
            "The generated locator exceeds the output limit.",
          );
        }
        return JSON.stringify({ selector: css });
      }
      default:
        throw new BrowserCommandRefused("Unknown page element operation.");
    }
    return "Done.";
  } finally {
    await element.dispose();
  }
}

export async function runPageInteraction(
  name: BrowserPageCommand,
  input: Record<string, unknown>,
  page: Page,
  check: () => void,
  held: Set<string>,
  viewChanged: () => boolean,
): Promise<string> {
  check();
  switch (name) {
    case "browser_highlight":
      return await highlightPage(page, input, check);
    case "browser_pdf":
    case "browser_screenshot":
      return await capture(page, name === "browser_pdf", input, check);
    case "browser_find":
      return await findVisibleLines(page, input, check);
    case "browser_press":
    case "browser_keydown":
    case "browser_keyup": {
      const key = textArgument(input, "key", 32);
      if (!navigationKeys.has(key) && !/^[ -~]$/.test(key)) {
        throw new BrowserCommandRefused(
          "Use a page editing key or a printable character.",
        );
      }
      if (key === "Delete" && held.has("Shift")) {
        throw new BrowserCommandRefused("Clipboard shortcuts are unavailable.");
      }
      if (name === "browser_keyup") {
        await page.keyboard.up(key as KeyInput);
        held.delete(key);
      } else if (name === "browser_keydown") {
        await page.keyboard.down(key as KeyInput);
        held.add(key);
      } else await page.keyboard.press(key as KeyInput);
      break;
    }
    case "browser_mousedown":
    case "browser_mouseup": {
      const button = input.button ?? "left";
      if (button !== "left" && button !== "middle" && button !== "right") {
        throw new BrowserCommandRefused("Invalid mouse button.");
      }
      if (name === "browser_mousedown") {
        await page.mouse.down({ button: button as MouseButton });
      } else await page.mouse.up({ button: button as MouseButton });
      break;
    }
    case "browser_mousemove": {
      const vp = page.viewport();
      if (!vp) {
        throw new BrowserCommandRefused("Viewport dimensions are unavailable.");
      }
      await page.mouse.move(
        numberArgument(input, "x", 0, vp.width - 1),
        numberArgument(input, "y", 0, vp.height - 1),
      );
      break;
    }
    case "browser_mousewheel":
      await page.mouse.wheel({
        deltaX: numberArgument(input, "deltaX", -65536, 65536),
        deltaY: numberArgument(input, "deltaY", -65536, 65536),
      });
      break;
    case "browser_resize":
      await page.setViewport({
        ...page.viewport(),
        width: numberArgument(input, "width", 1, 4096),
        height: numberArgument(input, "height", 1, 4096),
      });
      break;
    default:
      return await elementCommand(name, input, page, check, viewChanged);
  }
  return "Done.";
}
