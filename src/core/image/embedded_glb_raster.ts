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
