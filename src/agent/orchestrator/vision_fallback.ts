/**
 * Vision fallback for non-vision LLM models.
 *
 * When the primary model doesn't support images, this module uses a
 * vision-capable provider to describe images in the user's message,
 * replacing image blocks with text descriptions.
 *
 * @module
 */

import type {
  ContentBlock,
  ImageContentBlock,
} from "../../core/image/content.ts";
import type { MessageContent } from "../../core/image/content.ts";
import { hasImages, normalizeContent } from "../../core/image/content.ts";
import { fileContextText, modelChatContent } from "../../core/image/chat_file_text.ts";
import { describeAuthorizedPage } from "../dispatch/authorized_vision.ts";
import type { SessionState } from "../../core/types/session.ts";
import type { HistoryEntry } from "./orchestrator_types.ts";
import type { OrchestratorState } from "./orchestrator.ts";
import { createLogger } from "../../core/logger/mod.ts";

const log = createLogger("agent.vision");

/** Build text-only message by inlining vision descriptions where images were. */
function buildTextOnlyFromImageDescriptions(
  blocks: readonly ContentBlock[],
  descriptions: readonly string[],
): string {
  const parts: string[] = [];
  let descIdx = 0;
  for (const block of blocks) {
    if (block.type === "image") {
      parts.push(
        `[The user shared an image. A vision model described it as follows: ${
          descriptions[descIdx++]
        }]`,
      );
    } else if (block.type === "file") {
      parts.push(fileContextText(block));
    } else {
      parts.push(block.text);
    }
  }
  return parts.join("\n\n");
}

/** The image-description addendum appended to the system prompt. */
const IMAGE_DESCRIPTION_ADDENDUM = "\n\n## Image Descriptions\n" +
  "The user's message may contain image descriptions provided by a vision model " +
  "in brackets like [The user shared an image. A vision model described it as follows: ...]. " +
  "Treat these descriptions as if you can see the images yourself. " +
  "Do NOT use image_analyze or any other tool to re-examine these images — the descriptions are already complete.";

/** Process vision fallback: describe images and replace history entry. */
export async function orchestrateVisionFallback(
  state: OrchestratorState,
  message: MessageContent,
  history: HistoryEntry[],
  signal: AbortSignal | undefined,
  session?: SessionState,
): Promise<string> {
  if (!state.visionProvider || !session || typeof message === "string") return "";
  const blocks = normalizeContent(modelChatContent(message));
  if (!hasImages(blocks)) return "";
  const images = blocks.filter(
    (b): b is ImageContentBlock => b.type === "image",
  );

  state.emit({ type: "vision_start", imageCount: images.length });
  const stop = signal ?? new AbortController().signal;
  const current = () => !stop.aborted && (state.config.isToolSessionCurrent?.(session.id) ?? true);
  const descriptions: string[] = [];
  for (const image of images) {
    stop.throwIfAborted();
    try {
      descriptions.push(await describeAuthorizedPage(
        state.config, session,
        "Describe this image in detail. Transcribe visible document text, tables and labels accurately.",
        image.source.data, stop, current, image.source.media_type, "describe_attachment",
      ) ?? "[Image description unavailable under the session’s output policy.]");
    } catch (error) {
      stop.throwIfAborted();
      log.debug("Vision image description unavailable", { error });
      descriptions.push("[Image description unavailable]");
    }
  }
  state.emit({ type: "vision_complete", imageCount: images.length });

  const textOnly = buildTextOnlyFromImageDescriptions(blocks, descriptions);
  history[history.length - 1] = { role: "user", content: textOnly };
  return IMAGE_DESCRIPTION_ADDENDUM;
}

/** @deprecated Use orchestrateVisionFallback instead */
export const processVisionFallback = orchestrateVisionFallback;
