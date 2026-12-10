/**
 * Base64 encoding for images and document previews.
 *
 * @module
 */

/** Encode bytes in bounded chunks to avoid exceeding the argument limit. */
export function encodeImageBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
