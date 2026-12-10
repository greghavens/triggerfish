/**
 * Reads model inventory JSON with limits on response size and model count.
 *
 * @module
 */

/** Bound decoded transfer size even when a server omits its content length. */
export async function readInventoryJson(response: Response, maxBytes: number) {
  if (
    !response.body || Number(response.headers.get("content-length")) > maxBytes
  ) {
    await response.body?.cancel();
    throw new Error("Model inventory exceeds the response limit.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let json = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        throw new Error("Model inventory exceeds the response limit.");
      }
      json += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export const MAX_INVENTORY_MODELS = 1500;
export const MAX_INVENTORY_PAGE_BYTES = 4 * 1024 * 1024;
