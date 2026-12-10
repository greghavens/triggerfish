/** @module tools/browser/tools/video_webm */

import type { Page } from "puppeteer-core";
import { encodeBufferToBase64 } from "./tools_page.ts";
import { BrowserCommandRefused } from "./page_interactions.ts";

export interface VideoOverlay {
  title?: string;
  description?: string;
  action?: string;
  box?: { x: number; y: number; width: number; height: number };
  position?: string;
}
export interface VideoFrame {
  at: number;
  png: Uint8Array;
  overlay: VideoOverlay;
}

const width = 640, height = 360;
const outputLimit = 4 * 1024 * 1024;
const textEncoder = new TextEncoder();

function join(parts: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function integer(value: number): Uint8Array {
  const bytes: number[] = [];
  do {
    bytes.unshift(value % 256);
    value = Math.floor(value / 256);
  } while (value);
  return Uint8Array.from(bytes);
}

function element(
  id: number,
  content: Uint8Array | Uint8Array[] | string | number,
): Uint8Array {
  const data = typeof content === "string"
    ? textEncoder.encode(content)
    : typeof content === "number"
    ? integer(content)
    : Array.isArray(content)
    ? join(content)
    : content;
  let length = 1;
  while (data.length >= 2 ** (7 * length) - 1) length++;
  return join([integer(id), integer(data.length + 2 ** (7 * length)), data]);
}

// Each lossy WebP holds one intra-coded VP8 frame. Verify the RIFF chunk and
// keyframe header before putting its bitstream in a Matroska SimpleBlock.
function keyframe(webp: Uint8Array): Uint8Array {
  const data = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  if (
    webp.length >= 30 && data.getUint32(0) === 0x52494646 &&
    data.getUint32(8) === 0x57454250 &&
    data.getUint32(4, true) + 8 === webp.length
  ) {
    for (let at = 12; at + 8 <= webp.length;) {
      const length = data.getUint32(at + 4, true);
      const start = at + 8;
      if (start + length > webp.length) break;
      if (
        data.getUint32(at) === 0x56503820 && length >= 10 &&
        (webp[start] & 1) === 0 && webp[start + 3] === 0x9d &&
        webp[start + 4] === 1 && webp[start + 5] === 0x2a &&
        data.getUint16(start + 6, true) === width &&
        data.getUint16(start + 8, true) === height
      ) {
        return webp.subarray(start, start + length);
      }
      at = start + length + (length % 2);
    }
  }
  throw new BrowserCommandRefused(
    "The private video encoder did not produce a VP8 frame.",
  );
}

function webm(blocks: Uint8Array[], duration: number) {
  const ebml = element(0x1a45dfa3, [
    element(0x4286, 1),
    element(0x42f7, 1),
    element(0x42f2, 4),
    element(0x42f3, 8),
    element(0x4282, "webm"),
    element(0x4287, 2),
    element(0x4285, 2),
  ]);
  const float = new Uint8Array(8);
  new DataView(float.buffer).setFloat64(0, duration);
  const info = element(0x1549a966, [
    element(0x2ad7b1, 1000000),
    element(0x4d80, "Triggerfish"),
    element(0x5741, "Triggerfish"),
    element(0x4489, float),
  ]);
  const track = element(0x1654ae6b, [
    element(0xae, [
      element(0xd7, 1),
      element(0x73c5, 1),
      element(0x83, 1),
      element(0x86, "V_VP8"),
      element(0xe0, [element(0xb0, width), element(0xba, height)]),
    ]),
  ]);
  return join([ebml, element(0x18538067, [info, track, ...blocks])]);
}

// Runs solely in a new, offline about:blank context. Input consists of bounded
// screenshots from the managed page and literal strings drawn on a canvas.
async function rasterize(
  input: { png: string; overlay: VideoOverlay; width: number; height: number },
) {
  const binary = atob(input.png);
  const raw = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const frame = await createImageBitmap(new Blob([raw], { type: "image/png" }));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = input.width;
    canvas.height = input.height;
    const ctx = canvas.getContext("2d")!;
    const ratio = Math.min(
      canvas.width / frame.width,
      canvas.height / frame.height,
    );
    ctx.fillStyle = "black";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(
      frame,
      (canvas.width - frame.width * ratio) / 2,
      (canvas.height - frame.height * ratio) / 2,
      frame.width * ratio,
      frame.height * ratio,
    );
    const { title, description, action, position } = input.overlay;
    if (title) {
      ctx.fillStyle = "rgba(15,22,30,.86)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "white";
      ctx.textAlign = "center";
      ctx.font = "bold 27px sans-serif";
      ctx.fillText(
        title,
        canvas.width / 2,
        canvas.height / 2 - 12,
        canvas.width - 50,
      );
      if (description) {
        ctx.font = "17px sans-serif";
        ctx.fillText(
          description,
          canvas.width / 2,
          canvas.height / 2 + 24,
          canvas.width - 50,
        );
      }
    } else if (action) {
      const box = input.overlay.box;
      if (box) {
        const w = frame.width * ratio, h = frame.height * ratio;
        ctx.strokeStyle = "#f40061";
        ctx.lineWidth = 3;
        ctx.strokeRect(
          (canvas.width - w) / 2 + box.x * w,
          (canvas.height - h) / 2 + box.y * h,
          box.width * w,
          box.height * h,
        );
      }
      ctx.font = "bold 16px sans-serif";
      const w = ctx.measureText(action).width + 24;
      const x = position?.endsWith("left") ? 12 : canvas.width - w - 12;
      const y = position?.startsWith("bottom") ? canvas.height - 46 : 12;
      ctx.fillStyle = "rgba(15,22,30,.85)";
      ctx.fillRect(x, y, w, 32);
      ctx.fillStyle = "white";
      ctx.fillText(action, x + 12, y + 21);
    }
    return canvas.toDataURL("image/webp", 0.68);
  } finally {
    frame.close();
  }
}

export async function encodePageVideo(
  page: Page,
  frames: readonly VideoFrame[],
  duration: number,
  check: () => void,
) {
  check();
  const context = await page.browser().createBrowserContext();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const encode = async () => {
      check();
      const encoder = await context.newPage();
      await encoder.setOfflineMode(true);
      const blocks: Uint8Array[] = [];
      let size = 0;
      for (const frame of frames) {
        check();
        if (encoder.url() !== "about:blank") {
          throw new BrowserCommandRefused("The private video encoder changed.");
        }
        const result = await encoder.evaluate(rasterize, {
          png: encodeBufferToBase64(frame.png),
          overlay: frame.overlay,
          width,
          height,
        });
        check();
        if (
          !result.startsWith("data:image/webp;base64,") ||
          result.length > 2 * 1024 * 1024
        ) throw new BrowserCommandRefused("The private video encoder failed.");
        const bytes = Uint8Array.fromBase64(
          result.slice("data:image/webp;base64,".length),
        );
        const vp8 = keyframe(bytes);
        const block = element(0x1f43b675, [
          element(0xe7, frame.at),
          element(0xa3, join([Uint8Array.of(0x81, 0, 0, 0x80), vp8])),
        ]);
        size += block.length;
        if (size + 1024 > outputLimit) {
          if (!blocks.length) {
            throw new BrowserCommandRefused(
              "The recording exceeds the output limit.",
            );
          }
          return {
            bytes: webm(blocks, frame.at),
            duration: frame.at,
            limited: true,
          };
        }
        blocks.push(block);
      }
      check();
      return { bytes: webm(blocks, duration), duration, limited: false };
    };
    return await Promise.race([
      encode(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() =>
          reject(
            new BrowserCommandRefused(
              "The video encoder exceeded its time limit.",
            ),
          ), 15000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    await context.close().catch(() => {});
  }
}
