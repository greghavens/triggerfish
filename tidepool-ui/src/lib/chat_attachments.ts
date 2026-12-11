import { encodeImageBytes } from "../../../src/core/image/base64.ts";
import { attachmentImagePixels, MAX_ATTACHMENT_PIXELS } from "../../../src/core/image/raster_image_dimensions.ts";
import { previewableDocument } from "../../../src/core/image/document_processing.ts";
import { encodeThumbnail } from "./thumbnail_encoding.js";
import { documentThumbnail } from "./document_thumbnail.js";
import {
  chatImageMediaType,

  type ChatAttachment,
  type ChatFileSource,
  type ImageContentBlock,
} from "../../../src/core/image/content.ts";

const paths = new WeakMap<File,string>();
export function droppedNativeFile(file: { name: string; data: string; origin?:string }): File {
  const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
  const item=new File([bytes],file.name); if(file.origin) paths.set(item,file.origin); return item;
}

export function chatFileSource(file: File, pasted: boolean): ChatFileSource {
  const origin = paths.get(file);
  const clipboardImage = !origin && pasted && !!chatImageMediaType(file.name, file.type);
  return { name: file.name, origin, ...(clipboardImage && {clipboardImage: true}) };
}

export function readChatFile(file: File, pasted = false): Promise<ChatAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = async () => {
      const url = String(reader.result);
      const data = url.slice(url.indexOf(",") + 1);
      const metadata = chatFileSource(file, pasted);
      const origin = metadata.clipboardImage ? "clipboard" : metadata.origin;
      const mimeType = chatImageMediaType(file.name, file.type);
      if (data && mimeType) {
        resolve(await withThumbnail({
          type: "image",origin,
          ...(!metadata.clipboardImage && { name: file.name }),
          source: { type: "base64", media_type: mimeType, data },
        }));
      } else {
        const attachment = { type: "file" as const, name: file.name, data,origin };
        const thumbnail = file.type === "application/pdf" || previewableDocument(attachment)
          ? await documentThumbnail(data,file.name) : undefined;
        resolve({ ...attachment, ...(thumbnail && { thumbnail }) });
      }
    };
    reader.readAsDataURL(file);
  });
}

/** Read verified images before asking the browser to decode a thumbnail. */
export async function readChatImages(files: readonly File[], existing: readonly ImageContentBlock[]) {
  let totalPixels = existing.reduce((sum, { source }) => sum +
    (attachmentImagePixels(Uint8Array.from(atob(source.data), (char) => char.charCodeAt(0)), source.media_type) ?? 0), 0);
  const images: ImageContentBlock[] = [];
  for (const file of files) {
    const mediaType = chatImageMediaType(file.name, file.type);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pixels = mediaType && attachmentImagePixels(bytes, mediaType);
    if (!mediaType || !pixels || (totalPixels += pixels) > MAX_ATTACHMENT_PIXELS) {
      throw Error("Choose static PNG, JPEG, WebP or GIF images within 16 million total pixels.");
    }
    images.push({
      type: "image",
      name: file.name,
      origin: chatFileSource(file, false).origin,
      source: { type: "base64", media_type: mediaType, data: encodeImageBytes(bytes) },
    });
  }
  return await Promise.all(images.map(withThumbnail));
}

/** Use the center square of the original at the density of the larger draft preview. */
export async function withThumbnail(image: ImageContentBlock): Promise<ImageContentBlock> {
  const preview = new Image();
  preview.src = `data:${image.source.media_type};base64,${image.source.data}`;
  try {
    await preview.decode();
    const side = Math.min(preview.naturalWidth, preview.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(side, 244);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return image;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = "high";
    context.drawImage(preview, (preview.naturalWidth - side) / 2, (preview.naturalHeight - side) / 2,
      side, side, 0, 0, canvas.width, canvas.height);
    const thumbnail = encodeThumbnail(canvas);
    if (thumbnail) return { ...image, thumbnail, thumbnailVersion: 2 };
  } catch {
    // Keep the original attachment if the browser cannot decode its preview.
  }
  return image;
}
