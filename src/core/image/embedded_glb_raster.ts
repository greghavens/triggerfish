/**
 * Validates raster textures embedded in binary glTF attachments.
 *
 * @module
 */

import { isGeneratedImage } from "./generated_image.ts";

/** Accept only bounded raster data embedded directly in a GLB image URI. */
export function isEmbeddedGlbRaster(uri: unknown): boolean {
  if (typeof uri !== "string") return false;
  const header = /^data:(image\/(?:jpeg|png|webp));base64,/.exec(uri);
  return !!header &&
    isGeneratedImage({
      media_type: header[1],
      data: uri.slice(header[0].length),
    });
}

/** Raster texture types decoded by both the GLB loader and the preview. */
export function isEmbeddedGlbImage(image: unknown): boolean {
  if (!image || typeof image !== "object") return false;
  const { uri, mimeType, bufferView } = image as Record<string, unknown>;
  return uri !== undefined
    ? isEmbeddedGlbRaster(uri)
    : Number.isSafeInteger(bufferView) && (bufferView as number) >= 0 &&
      (mimeType === "image/png" || mimeType === "image/jpeg" ||
        mimeType === "image/webp");
}
