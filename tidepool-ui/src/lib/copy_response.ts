/** PNG is the interoperable clipboard representation for raster images. */
async function png(image: HTMLImageElement): Promise<Blob> {
  await image.decode();
  if (image.src.startsWith("data:image/png;base64,")) {
    const bytes = Uint8Array.from(atob(image.src.split(",")[1]), c => c.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  }
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw Error("Image unavailable.");
  context.drawImage(image, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob =>
    blob ? resolve(blob) : reject(Error("Image unavailable.")), "image/png"));
}

export async function copyResponse(text: string, image?: HTMLImageElement) {
  const native = (globalThis as typeof globalThis & { __TAURI__?: { core: {
    invoke(command: string, args: Record<string, unknown>): Promise<void>;
  } } }).__TAURI__;
  if (native && /Linux/.test(navigator.platform)) {
    await native.core.invoke("copy_chat_response", { text, image: image?.src ?? null });
    return;
  }
  if (image) {
    // Start the write in the click handler while WebKit still has user activation.
    const data: Record<string, Blob | Promise<Blob>> = { "image/png": png(image) };
    if (text) data["text/plain"] = new Blob([text], { type: "text/plain" });
    await navigator.clipboard.write([new ClipboardItem(data)]);
    return;
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const write = (event: ClipboardEvent) => {
    event.clipboardData?.setData("text/plain", text);
    event.preventDefault();
  };
  document.addEventListener("copy", write);
  try {
    if (!document.execCommand("copy")) throw Error("Clipboard unavailable.");
  } finally {
    document.removeEventListener("copy", write);
  }
}
