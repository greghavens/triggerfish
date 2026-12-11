/** Authorizes bounded Code uploads without creating a parallel media store. */
import { CheckoutReferenceError } from "../core/conversation/checkout_file_references.ts";
import {
  type ImageContentBlock,
  parseChatContent,
} from "../core/image/content.ts";
import {
  attachmentImagePixels,
  MAX_ATTACHMENT_PIXELS,
} from "../core/image/raster_image_dimensions.ts";
import { deployedInputLevel } from "../core/security/chat_intake.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";

export function parseCodeImages(value: unknown): ImageContentBlock[] {
  if (value === undefined || Array.isArray(value) && !value.length) return [];
  const parsed = parseChatContent(value);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((block): block is ImageContentBlock =>
      block.type === "image" && block.origin !== "clipboard"
    )
  ) {
    throw new CheckoutReferenceError(
      "Choose supported image files within the attachment size limit.",
    );
  }
  return parsed.map((
    { intakeTicket: _, clipboardTicket: _clipboard, ...image },
  ) => image);
}

export function validateCodeImages(
  images: readonly ImageContentBlock[],
  classification: ClassificationLevel,
  strict = true,
) {
  if (!images.length) return;
  if (!canFlowTo(deployedInputLevel(images), classification)) {
    throw new CheckoutReferenceError(
      "The Code session classification blocks the selected images.",
    );
  }
  if (!strict) return;
  let pixels = 0;
  for (const { source, thumbnail } of images) {
    const size = attachmentImagePixels(
      Uint8Array.fromBase64(source.data),
      source.media_type,
    );
    if (
      !size || (pixels += size) > MAX_ATTACHMENT_PIXELS ||
      thumbnail &&
        (attachmentImagePixels(
            Uint8Array.fromBase64(thumbnail),
            "image/jpeg",
          ) ?? Infinity) > 244 * 244
    ) {
      throw new CheckoutReferenceError(
        "Choose static PNG, JPEG, WebP or GIF images within 16 million total pixels.",
      );
    }
  }
}

/** Identify only canonical Code upload fields within the shared chat frame allowance. */
export function codeImageFrameBytes(request: unknown): number {
  if (!request || typeof request !== "object" || !("action" in request)) {
    return 0;
  }
  const run = request.action === "run"
    ? request
    : request.action === "prompt_queue" && "operation" in request &&
        request.operation === "add" &&
        "entry" in request && typeof request.entry === "object"
    ? request.entry
    : undefined;
  if (!run || !("images" in run)) return 0;
  return parseCodeImages(run.images).reduce(
    (bytes, { source, thumbnail }) =>
      bytes + source.data.length + (thumbnail?.length ?? 0),
    0,
  );
}

export function hasCodePromptInput(
  prompt: string,
  images: readonly ImageContentBlock[],
) {
  return !!prompt.trim() || !!images.length;
}
