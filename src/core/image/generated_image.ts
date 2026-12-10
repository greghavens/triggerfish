/**
 * Represents generated image results for chat.
 *
 * @module
 */

import { base64ByteLength, MAX_IMAGE_BYTES } from "./content.ts";

export interface GeneratedImage {
  readonly media_type: "image/png" | "image/jpeg" | "image/webp";
  readonly data: string;
}

/** Only bounded raster bytes may enter the conversation's image store. */
export function isGeneratedImage(value: unknown): value is GeneratedImage {
  if (
    !value || typeof value !== "object" || !("data" in value) ||
    !("media_type" in value)
  ) return false;
  const { data, media_type } = value;
  if (
    typeof data !== "string" || !data.length || data.length % 4 ||
    base64ByteLength(data) > MAX_IMAGE_BYTES ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
  ) return false;
  const header = atob(data.slice(0, 16));
  if (media_type === "image/png") return header.startsWith("\x89PNG\r\n\x1a\n");
  if (media_type === "image/jpeg") return header.startsWith("\xff\xd8\xff");
  return media_type === "image/webp" && header.startsWith("RIFF") &&
    header.slice(8) === "WEBP";
}
