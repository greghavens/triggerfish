import { MAX_CHAT_THUMBNAIL_BYTES, base64ByteLength } from "../../../src/core/image/content.ts";

export function encodeThumbnail(canvas: HTMLCanvasElement): string | undefined {
  for (const quality of [0.92, 0.78, 0.6]) {
    const jpeg = canvas.toDataURL("image/jpeg", quality).split(",")[1];
    if (jpeg && base64ByteLength(jpeg) <= MAX_CHAT_THUMBNAIL_BYTES) return jpeg;
  }
}
