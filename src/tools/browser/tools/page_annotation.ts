/** @module tools/browser/tools/page_annotation */

import type { Page } from "puppeteer-core";
import type {
  BrowserAnnotationImage,
  BrowserAnnotationMark,
} from "../../../core/types/browser_annotation.ts";
import { parseBrowserAnnotation } from "../../../core/types/browser_annotation.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { BrowserCommandRefused, captureViewport } from "./page_interactions.ts";
import { encodeBufferToBase64 } from "./tools_page.ts";

const pngPrefix = "data:image/png;base64,";
const imageLimit = 1500000;

async function offline<T>(
  page: Page,
  check: () => void,
  render: (encoder: Page) => Promise<T>,
) {
  check();
  const context = await page.browser().createBrowserContext();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        check();
        const encoder = await context.newPage();
        await encoder.setOfflineMode(true);
        check();
        if (encoder.url() !== "about:blank") {
          throw new BrowserCommandRefused(
            "The private image renderer changed.",
          );
        }
        const result = await render(encoder);
        check();
        return result;
      })(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(new BrowserCommandRefused("The image renderer timed out.")),
          10000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    await context.close().catch(() => {});
  }
}

// This function executes in a new offline about:blank page, never the reviewed
// document. Coordinates and region crops refer to the same immutable pixel grid.
async function draw(
  input: { png: string; marks?: ReadonlyArray<BrowserAnnotationMark> },
) {
  const raw = Uint8Array.from(atob(input.png), (c) => c.charCodeAt(0));
  const image = await createImageBitmap(new Blob([raw], { type: "image/png" }));
  try {
    const canvas = document.createElement("canvas");
    const ratio = Math.min(1, 1024 / image.width, 768 / image.height);
    canvas.width = Math.max(1, Math.round(image.width * ratio));
    canvas.height = Math.max(1, Math.round(image.height * ratio));
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const crops: string[] = [];
    let preview = "";
    if (input.marks) {
      const crop = document.createElement("canvas");
      // Crop before drawing any marks so overlapping boxes retain the original pixels.
      for (const mark of input.marks) {
        crop.width = mark.width;
        crop.height = mark.height;
        crop.getContext("2d")!.drawImage(
          canvas,
          mark.x,
          mark.y,
          mark.width,
          mark.height,
          0,
          0,
          mark.width,
          mark.height,
        );
        crops.push(crop.toDataURL("image/png").slice(22));
      }
      input.marks.forEach((mark, i) => {
        ctx.lineWidth = 3;
        ctx.strokeStyle = "#e00045";
        ctx.strokeRect(
          mark.x + 1,
          mark.y + 1,
          Math.max(1, mark.width - 2),
          Math.max(1, mark.height - 2),
        );
        ctx.fillStyle = "#990035";
        ctx.fillRect(mark.x, mark.y, 20, 20);
        ctx.fillStyle = "white";
        ctx.font = "bold 14px sans-serif";
        ctx.fillText(String(i + 1), mark.x + 5, mark.y + 15);
      });
    } else {
      const thumb = document.createElement("canvas");
      thumb.width = 64;
      thumb.height = Math.max(
        1,
        Math.min(32, Math.round(32 * canvas.height / canvas.width)),
      );
      const pixels = thumb.getContext("2d", { willReadFrequently: true })!;
      pixels.drawImage(canvas, 0, 0, thumb.width, thumb.height);
      const rgb = pixels.getImageData(0, 0, thumb.width, thumb.height).data;
      const shades = " .:-=+*#%@";
      for (let y = 0; y < thumb.height; y++) {
        for (let x = 0; x < thumb.width; x++) {
          const i = (y * thumb.width + x) * 4;
          preview += shades[
            Math.round(
              (0.2126 * rgb[i] + 0.7152 * rgb[i + 1] + 0.0722 * rgb[i + 2]) *
                (shades.length - 1) / 255,
            )
          ];
        }
        preview += "\n";
      }
    }
    return {
      png: canvas.toDataURL("image/png"),
      width: canvas.width,
      height: canvas.height,
      preview,
      crops,
    };
  } finally {
    image.close();
  }
}

export async function reviewPageDesign(
  page: Page,
  context: ToolExecutionContext | undefined,
  valid: () => boolean,
) {
  const ask = context?.annotateBrowserPage;
  if (!ask || !context?.bindResponseSource) {
    throw new BrowserCommandRefused(
      "An interactive owner review is unavailable.",
    );
  }
  const check = () => {
    if (!valid()) {
      throw new BrowserCommandRefused(
        "The reviewed page or its authority changed.",
      );
    }
  };
  const frame = await captureViewport(page, check);
  const png = encodeBufferToBase64(frame);
  const rendered = await offline(
    page,
    check,
    (encoder) => encoder.evaluate(draw, { png }),
  );
  if (!rendered.png.startsWith(pngPrefix) || rendered.png.length > imageLimit) {
    throw new BrowserCommandRefused(
      "The screenshot exceeds the owner review limit.",
    );
  }
  const image: BrowserAnnotationImage = {
    width: rendered.width,
    height: rendered.height,
    png: rendered.png.slice(pngPrefix.length),
    preview: rendered.preview,
  };
  check();
  const response = await ask(image, valid);
  check();
  if (!response) {
    throw new BrowserCommandRefused("Owner review was cancelled or withheld.");
  }
  const marks = parseBrowserAnnotation(JSON.stringify(response), image);
  if (!marks) throw new BrowserCommandRefused("Invalid owner annotations.");
  const result = await offline(
    page,
    check,
    (encoder) => encoder.evaluate(draw, { png: image.png, marks }),
  );
  if (
    !result.png.startsWith(pngPrefix) ||
    result.png.length + result.crops.reduce((n, c) => n + c.length, 0) >
      3 * imageLimit
  ) {
    throw new BrowserCommandRefused(
      "The annotated image exceeds the output limit.",
    );
  }
  check();
  return JSON.stringify({
    mimeType: "image/png",
    encoding: "base64",
    width: image.width,
    height: image.height,
    data: result.png.slice(pngPrefix.length),
    regions: marks.map((mark, i) => ({
      ...mark,
      snapshot: {
        mimeType: "image/png",
        encoding: "base64",
        data: result.crops[i],
      },
    })),
  });
}
