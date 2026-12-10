/**
 * Requests generated images and validates the returned image payload.
 *
 * @module
 */

import {
  generationEndpoint,
  type ImageGenerationConnection,
  OPENAI_IMAGE_ENDPOINT,
} from "../../core/generation_config.ts";
import {
  type GeneratedImage,
  isGeneratedImage,
} from "../../core/image/generated_image.ts";
import { MAX_IMAGE_BYTES } from "../../core/image/content.ts";

import {
  asGenerationRecord,
  generationDeadline,
  MAX_TASK_BYTES,
  readGenerationJson,
  sendGenerationRequest,
} from "./generation_http.ts";

const MAX_IMAGE_RESPONSE = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + MAX_TASK_BYTES;

export async function requestGeneratedImage(
  connection: ImageGenerationConnection,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<GeneratedImage> {
  const endpoint = generationEndpoint(
    connection.endpoint ?? OPENAI_IMAGE_ENDPOINT,
  );
  if (!endpoint) throw new Error("Invalid image generation endpoint.");
  const response = await sendGenerationRequest(
    endpoint,
    generationDeadline(signal, 180_000),
    current,
    connection.apiKey,
    { model: connection.model, prompt, n: 1 },
  );
  const items = asGenerationRecord(
    await readGenerationJson(response, MAX_IMAGE_RESPONSE),
  )?.data;
  const data = Array.isArray(items)
    ? asGenerationRecord(items[0])?.b64_json
    : undefined;
  for (const media_type of ["image/png", "image/jpeg", "image/webp"] as const) {
    const image = { media_type, data };
    if (isGeneratedImage(image)) return image;
  }
  throw new Error(
    "The image endpoint did not return a supported raster image.",
  );
}
