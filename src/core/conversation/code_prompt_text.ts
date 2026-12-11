import { codeSessionMentionIds } from "./code_session_mentions.ts";
import type { CheckoutFileReference } from "./checkout_file_references.ts";
import type { CodeReviewComment } from "./code_review_comment.ts";
import type { ChatAttachmentPreview, ImageContentBlock } from "../image/content.ts";

const uploadMarker = "\n\nAttached text file ";
export const CODE_TEXT_UPLOAD_BYTES = 24_000;
export const CODE_DRAFT_TEXT_CHARS = 75_000;
export const CODE_PROMPT_CHARS = 100_000;

export interface CodeDraftCapacity {
  readonly imageBytes: number;
  readonly textChars: number;
  readonly promptChars: number;
}

export function codeTextUploadSuffix(name: string, contents = ""): string {
  return uploadMarker + JSON.stringify(name) + "\n\n" + contents;
}

/** Read an upload's original JSON name boundary without re-encoding its contents. */
export function parseCodeTextUpload(value: unknown): { name: string; contents: string } | undefined {
  if (!value || typeof value !== "object" || !("suffix" in value) ||
    typeof value.suffix !== "string" || !value.suffix.startsWith(uploadMarker)) return;
  const end = value.suffix.indexOf("\n\n", uploadMarker.length);
  if (end < 0) return;
  try {
    const name: unknown = JSON.parse(value.suffix.slice(uploadMarker.length, end));
    if (typeof name === "string" && (!("name" in value) || value.name === name)) {
      return { name, contents: value.suffix.slice(end + 2) };
    }
  } catch {
    // An arbitrary uploaded prompt may have no serialized name boundary.
  }
}

export function restorableCodeTextUpload(value: unknown) {
  if (!value || typeof value !== "object" || !("name" in value)) return;
  const upload = parseCodeTextUpload(value);
  if (upload && new TextEncoder().encode(upload.contents).byteLength <= CODE_TEXT_UPLOAD_BYTES) return upload;
}
/** Separate a queued prompt's editable text from the uploaded file appended to it. */
export function codePromptText(value: {
  readonly prompt: string;
  readonly upload?: unknown;
  readonly attachmentOffset?: unknown;
}): { text: string; attachment?: { name: string; suffix: string } } {
  const { prompt, upload, attachmentOffset } = value;
  if (upload !== true) return { text: prompt };
  // Older queue entries used the same wire format without recording the boundary.
  const offset = typeof attachmentOffset === "number"
    ? attachmentOffset
    : prompt.indexOf(uploadMarker);
  if (
    !Number.isSafeInteger(offset) || offset <= 0 ||
    !prompt.startsWith(uploadMarker, offset)
  ) return { text: prompt };
  const suffix = prompt.slice(offset);
  const parsed = parseCodeTextUpload({ suffix });
  return parsed ? { text: prompt.slice(0, offset), attachment: { name: parsed.name, suffix } } : { text: prompt };
}

const plainPromptFields = new Set([
  "action",
  "project",
  "worktree",
  "session",
  "requestId",
  "prompt",
  "clipboard",
  "upload",
]);

/** Owner text whose complete input can be returned to the ordinary composer. */
export function codeQueuedDraftText(
  value: { readonly prompt?: string; readonly upload?: boolean },
) {
  if (
    Object.keys(value).some((key) => !plainPromptFields.has(key)) ||
    value.upload === true || typeof value.prompt !== "string"
  ) return;
  const text = value.prompt.trim();
  return text && !codeSessionMentionIds(text).length ? value.prompt : undefined;
}

const contextualPromptFields = new Set([
  ...plainPromptFields,
  "attachmentOffset",
  "checkoutFiles",
  "reviewComments",
  "images",
  "imagePreviews",
]);

export interface CodeQueuedDraft {
  readonly text: string;
  readonly clipboard: boolean;
  readonly checkoutFiles?: readonly CheckoutFileReference[];
  readonly reviewComments?: readonly CodeReviewComment[];
  readonly images?: readonly ImageContentBlock[];
  readonly imagePreviews?: readonly ChatAttachmentPreview[];
  readonly attachment?: { readonly name: string; readonly suffix: string };
}

/** Project validated owner input or its queue preview into an editable draft. */
export function codeQueuedDraft(value: {
  readonly prompt?: string;
  readonly clipboard?: boolean;
  readonly upload?: boolean;
  readonly attachmentOffset?: number;
  readonly checkoutFiles?: readonly CheckoutFileReference[];
  readonly reviewComments?: readonly CodeReviewComment[];
  readonly images?: readonly ImageContentBlock[];
  readonly imagePreviews?: readonly ChatAttachmentPreview[];
}): CodeQueuedDraft | undefined {
  if (
    Object.keys(value).some((key) => !contextualPromptFields.has(key)) ||
    typeof value.prompt !== "string" ||
    value.upload === true && value.attachmentOffset === undefined
  ) return;
  const { text, attachment } = codePromptText({ ...value, prompt: value.prompt });
  if (value.upload === true && !attachment || codeSessionMentionIds(text).length) return;
  const { checkoutFiles, reviewComments, images, imagePreviews } = value;
  if (!text.trim() && !images?.length && !imagePreviews?.length && !reviewComments?.length) return;
  return {
    text,
    clipboard: value.clipboard === true,
    ...(attachment && { attachment }),
    ...(checkoutFiles?.length && { checkoutFiles }),
    ...(reviewComments?.length && { reviewComments }),
    ...(images?.length && { images }),
    ...(imagePreviews?.length && { imagePreviews }),
  };
}

/** A running turn can honor bounded queued owner text without per-turn overrides or references. */
export function codeQueuedSteerText(value: { readonly prompt?: string; readonly upload?: boolean }) {
  const text = codeQueuedDraftText(value)?.trim();
  return text && text.length <= 8000 ? text : undefined;
}
