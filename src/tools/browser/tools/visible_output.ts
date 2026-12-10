/// <reference lib="dom" />
/** @module tools/browser/tools/visible_output */

import { RE2JS } from "re2js";
import { isSimpleBrowserSelector } from "../../../core/security/browser_projections.ts";
import type { Page } from "puppeteer-core";
import {
  BrowserCommandRefused,
  frameClient,
  textArgument,
} from "./page_interactions.ts";

/** Apply a bounded, linear-time expression to visible text, outside the page's JS realm. */
export async function findVisibleLines(
  page: Page,
  input: Record<string, unknown>,
  check: () => void,
) {
  const query = textArgument(input, "text", input.regex === true ? 256 : 4096);
  if (
    !query.trim() ||
    (input.regex !== undefined && typeof input.regex !== "boolean")
  ) {
    throw new BrowserCommandRefused(
      "Supply text and an optional boolean regex setting.",
    );
  }
  const literal = query.toLowerCase();
  let pattern: RE2JS | undefined;
  if (input.regex) {
    const delimited = /^\/(.*)\/([a-z]*)$/.exec(query);
    if (delimited && !["", "i"].includes(delimited[2])) {
      throw new BrowserCommandRefused("Only the i regex flag is supported.");
    }
    try {
      pattern = RE2JS.compile(
        delimited?.[1] ?? query,
        delimited?.[2] === "i" ? RE2JS.CASE_INSENSITIVE : 0,
      );
    } catch {
      throw new BrowserCommandRefused("Invalid RE2 search expression.");
    }
  }
  // RE2 matching is linear in text length times compiled program size.
  const instructions = pattern?.programSize() ?? 1;
  if (instructions > 256) {
    throw new BrowserCommandRefused("Regex exceeds the instruction limit.");
  }
  const limit = Math.min(
    524288,
    Math.floor(1_000_000 / Math.max(1, instructions)),
  );
  // Snapshot visible lines once and bound what crosses into the runtime.
  const frame = page.mainFrame();
  if (
    !("isolatedRealm" in frame) || typeof frame.isolatedRealm !== "function"
  ) throw new BrowserCommandRefused();
  const realm = frame.isolatedRealm() as {
    evaluate(
      fn: (limit: number) => { text: string; truncated: boolean },
      limit: number,
    ): Promise<{ text: string; truncated: boolean }>;
  };
  const snap = await realm.evaluate((limit) => {
    const rendered = document.body?.innerText ?? "";
    return {
      text: rendered.slice(0, limit),
      truncated: rendered.length > limit,
    };
  }, limit);
  check();
  const lines: string[] = [];
  for (const line of snap.text.split("\n")) {
    if (
      pattern
        ? pattern.matcher(line).find()
        : line.toLowerCase().includes(literal)
    ) lines.push(line.slice(0, 512));
    if (lines.length === 30) break;
  }
  return JSON.stringify({ lines, ...(snap.truncated && { truncated: true }) });
}

export function suggestedFilename(
  input: Record<string, unknown>,
  extension: string,
) {
  if (input.filename === undefined) return {};
  const name = textArgument(input, "filename", 100);
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/.test(name) ||
    !name.toLowerCase().endsWith("." + extension)
  ) {
    throw new BrowserCommandRefused(
      "Supply a download basename with the correct extension.",
    );
  }
  return { filename: name };
}

/** Capture the visible viewport, or its intersection with a Chromium-resolved element. */
export async function captureViewportRegion(
  page: Page,
  input: Record<string, unknown>,
  check: () => void,
  maxBytes: number,
) {
  const client = frameClient(page.mainFrame());
  const selector = input.selector === undefined
    ? undefined
    : textArgument(input, "selector");
  if (selector !== undefined && !isSimpleBrowserSelector(selector)) {
    throw new BrowserCommandRefused(
      "Select a visible element by one ID, class or tag.",
    );
  }
  if (input.hires !== undefined && typeof input.hires !== "boolean") {
    throw new BrowserCommandRefused("Invalid hires setting.");
  }
  let nodeId: number | undefined;
  if (selector !== undefined) {
    const doc = await client.send("DOM.getDocument", { depth: 0 });
    nodeId = (await client.send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector,
    })).nodeId;
    if (!nodeId) {
      throw new BrowserCommandRefused("The page element was not found.");
    }
    check();
    await client.send("DOM.scrollIntoViewIfNeeded", { nodeId });
  }
  check();
  const { cssVisualViewport: viewport } = await client.send(
    "Page.getLayoutMetrics",
  );
  let left = 0,
    top = 0,
    right = viewport.clientWidth,
    bottom = viewport.clientHeight;
  if (nodeId) {
    const { model } = await client.send("DOM.getBoxModel", { nodeId });
    const q = model.border;
    left = Math.max(left, Math.floor(Math.min(q[0], q[2], q[4], q[6])));
    right = Math.min(right, Math.ceil(Math.max(q[0], q[2], q[4], q[6])));
    top = Math.max(top, Math.floor(Math.min(q[1], q[3], q[5], q[7])));
    bottom = Math.min(bottom, Math.ceil(Math.max(q[1], q[3], q[5], q[7])));
  }
  const scale = input.hires === true ? 2 : 1;
  const width = right - left, height = bottom - top;
  if (
    viewport.scale !== 1 || width <= 0 || height <= 0 ||
    width * height * scale * scale > 16_777_216
  ) throw new BrowserCommandRefused("Unsupported screenshot dimensions.");
  check();
  const { data } = await client.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip: {
      x: viewport.pageX + left,
      y: viewport.pageY + top,
      width,
      height,
      scale,
    },
  });
  check();
  if (data.length > Math.ceil(maxBytes / 3) * 4) {
    throw new BrowserCommandRefused("Screenshot exceeds the output limit.");
  }
  const bytes = Uint8Array.fromBase64(data);
  if (bytes.length > maxBytes) {
    throw new BrowserCommandRefused("Screenshot exceeds the output limit.");
  }
  return bytes;
}
