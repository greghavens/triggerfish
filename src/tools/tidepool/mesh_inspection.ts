/**
 * Renders a mesh for inspection in Tidepool.
 *
 * @module
 */

import puppeteer from "puppeteer-core";
import { isGeneratedImage } from "../../core/image/generated_image.ts";
import { bundledChromium } from "../../core/runtime/chromium.ts";
import { buildTidepoolHtml } from "./ui.ts";

const MAX_GLB_CHARS = Math.ceil((20 * 1024 * 1024) / 3) * 4;
const INSPECTION_HEAD = '<head><meta name="tidepool-mesh-inspection">' +
  '<meta http-equiv="Content-Security-Policy" content="' +
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  'img-src blob: data:; connect-src blob: data:">';
let rendering = false;

/** Render a chat-owned GLB in a fresh sandboxed Chromium without network access. */
export async function renderMeshInspection(
  data: string,
  turnSignal: AbortSignal,
) {
  if (data.length > MAX_GLB_CHARS) {
    throw new Error("The GLB exceeds the inspection size limit.");
  }
  if (rendering) throw new Error("The mesh renderer is busy.");
  const signal = AbortSignal.any([turnSignal, AbortSignal.timeout(25_000)]);
  rendering = true;
  try {
    const executablePath = await bundledChromium();
    signal.throwIfAborted();
    const browser = await puppeteer.launch({
      executablePath,
      headless: true,
      pipe: true,
      timeout: 10_000,
      protocolTimeout: 12_000,
      args: [
        "--use-angle=swiftshader",
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND",
      ],
    });
    const cancel = () => {
      void browser.close().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      const page = await browser.newPage();
      await page.setOfflineMode(true);
      await page.setViewport({ width: 420, height: 420, deviceScaleFactor: 1 });
      await page.setContent(
        buildTidepoolHtml().replace("<head>", INSPECTION_HEAD),
        {
          timeout: 8_000,
        },
      );
      await page.waitForFunction(() => "captureMeshInspection" in globalThis, {
        timeout: 4_000,
      });
      const capture = await page.evaluate((base64) => {
        const scope = globalThis as typeof globalThis & {
          captureMeshInspection: (data: string) => Promise<string>;
        };
        return scope.captureMeshInspection(base64);
      }, data);
      signal.throwIfAborted();
      const image = { media_type: "image/jpeg", data: capture };
      if (!isGeneratedImage(image)) {
        throw new Error("Invalid mesh inspection image.");
      }
      return image;
    } finally {
      signal.removeEventListener("abort", cancel);
      await browser.close().catch(() => {});
    }
  } finally {
    rendering = false;
  }
}
