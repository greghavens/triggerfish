import { stoppedSteerReceipt } from "./code_turn_admission.ts";
import {
  hasPromptSkillMention,
  mentionedSkills,
  parsePromptSkillReference,
  parsePromptSkillReferences,
  type PromptSkillReference,
} from "../core/conversation/skill_activation.ts";
/** Code's adapter to the shared durable conversation prompt queue. @module */

import {
  CheckoutReferenceError,
  parseCheckoutFileReferences,
} from "../core/conversation/checkout_file_references.ts";
import {
  attachmentBytes,
  chatAttachments,
  MAX_CHAT_ATTACHMENTS,
  MAX_IMAGE_BYTES,
} from "../core/image/content.ts";
import {
  hasCodePromptInput,
  parseCodeImages,
  validateCodeImages,
} from "./code_image_input.ts";
import { parseCodeReviewComments } from "../core/conversation/code_review_comment.ts";
import {
  CODE_DRAFT_TEXT_CHARS,
  CODE_PROMPT_CHARS,
  type CodeDraftCapacity,
  codePromptText,
  codeQueuedDraft,
  type CodeQueuedDraft,
  codeQueuedDraftText,
  codeQueuedSteerText,
  codeTextUploadSuffix,
  restorableCodeTextUpload,
} from "../core/conversation/code_prompt_text.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import { isCodingPath } from "../core/coding_config.ts";
import type { MessageStore } from "../core/conversation/mod.ts";
import {
  convRecordKey,
  deserialiseConvRecord,
} from "../core/conversation/conversation_serde.ts";
import {
  applyPromptQueue,
  clearPromptQueueEntries,
  consumePromptQueueEntry,
  conversationPromptQueue,
  conversationQueueDelivery,
  deliveredPromptIds,
  pendingPromptIds,
  preparePromptWithdrawal,
  promotePromptQueueEntry,
  promptQueueKey,
  restoreConsumedPrompt,
  queuedPromptChanged,
} from "../core/conversation/prompt_queue.ts";
export { codeQueuedSteerText } from "../core/conversation/code_prompt_text.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import { publishedProjectSession } from "./project_transcripts.ts";
import { validSkillSelector } from "../tools/skills/operations/mod.ts";
import { isCodeSkillRevision } from "./code_session_skill.ts";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const runFields = new Set([
  "action",
  "project",
  "worktree",
  "session",
  "requestId",
  "prompt",
  "clipboard",
  "upload",
  "attachmentOffset",
  "checkoutFiles",
  "reviewComments",
  "images",
  "mode",
  "model",
  "directory",
  "source",
  "description",
  "metadata",
  "skill",
  "skillRevision",
  "promptSkill",
  "promptSkills",
]);
const metadataLimit = 16_384;

export class CodePromptQueueError extends Error {}

/** Opaque, bounded JSON metadata. It is stored with the input and never shown to the model. */
export function isCodeInputMetadata(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const text = JSON.stringify(value);
    return text.length <= metadataLimit && text.isWellFormed();
  } catch {
    return false;
  }
}

export function isCodeInputDescription(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 1024 &&
    value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
}

interface Scope {
  readonly channelPrefix: string;
  readonly project: string;
  readonly worktree: string;
  readonly classification: ClassificationLevel;
}

export const codePromptQueueLock = (channel: string) =>
  "code-prompt-queue:" + channel;

/** One validated queued Code run: a prompt, or an owner-selected skill activation. */
export type QueuedCodeRun = {
  readonly action: "run";
  readonly project: string;
  readonly worktree: string;
  readonly session: string;
  readonly requestId: string;
  readonly prompt?: string;
  readonly checkoutFiles?: ReturnType<typeof parseCheckoutFileReferences>;
  readonly clipboard?: boolean;
  readonly upload?: boolean;
  readonly attachmentOffset?: number;
  readonly mode?: "build" | "plan";
  readonly directory?: string;
  readonly model?: string;
  readonly skill?: string;
  readonly skillRevision?: string;
  readonly promptSkill?: PromptSkillReference;
  readonly promptSkills?: readonly PromptSkillReference[];
  readonly source?: "synthetic";
  readonly images?: ReturnType<typeof parseCodeImages>;
  readonly reviewComments?: ReturnType<typeof parseCodeReviewComments>;
  readonly description?: string;
  readonly metadata?: Record<string, unknown>;
};

function parseRun(
  value: unknown,
  scope: Scope,
  session: string,
  id: unknown,
): QueuedCodeRun {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    typeof id !== "string"
  ) {
    throw new CodePromptQueueError("Supply a Code prompt to queue.");
  }
  const run = value as Record<string, unknown>;
  if (run.skill !== undefined || run.skillRevision !== undefined) {
    // A queued skill activation names an installed skill and the reviewed
    // revision the owner selected. It carries no text: the instructions are
    // loaded and authorized again when the entry runs.
    if (
      Object.keys(run).some((key) =>
        !["action", "project", "worktree", "session", "requestId", "mode", "skill", "skillRevision"]
          .includes(key)
      ) ||
      run.action !== "run" || run.project !== scope.project ||
      run.worktree !== scope.worktree || run.session !== session ||
      (run.requestId !== undefined && run.requestId !== id) ||
      !validSkillSelector(run.skill) || !isCodeSkillRevision(run.skillRevision) ||
      (run.mode !== undefined && run.mode !== "build" && run.mode !== "plan")
    ) {
      throw new CodePromptQueueError(
        "The queued skill does not match this Code session.",
      );
    }
    return {
      action: "run" as const,
      project: scope.project,
      worktree: scope.worktree,
      session,
      requestId: id,
      skill: run.skill,
      skillRevision: run.skillRevision,
      ...(run.mode !== undefined && { mode: run.mode as "build" | "plan" }),
    } as QueuedCodeRun;
  }
  if (
    Object.keys(run).some((key) => !runFields.has(key)) ||
    run.action !== "run" || run.project !== scope.project ||
    run.worktree !== scope.worktree || run.session !== session ||
    (run.requestId !== undefined && run.requestId !== id) ||
    typeof run.prompt !== "string" ||
    run.prompt.length > CODE_PROMPT_CHARS || !run.prompt.isWellFormed() ||
    (run.clipboard !== undefined && typeof run.clipboard !== "boolean") ||
    (run.upload !== undefined && typeof run.upload !== "boolean") ||
    (run.attachmentOffset !== undefined &&
      (typeof run.attachmentOffset !== "number" ||
        !codePromptText({
          prompt: run.prompt,
          upload: run.upload,
          attachmentOffset: run.attachmentOffset,
        }).attachment)) ||
    (run.mode !== undefined && run.mode !== "build" && run.mode !== "plan") ||
    (run.directory !== undefined && !isCodingPath(run.directory)) ||
    (run.model !== undefined &&
      (typeof run.model !== "string" || !run.model.trim() ||
        run.model.length > 1024 ||
        /[\p{Cc}\p{Cf}]/u.test(run.model))) ||
    // Synthetic input is plain untrusted text: no attachments, references or
    // per-turn overrides, and no source other than the owner or "synthetic".
    (run.source !== undefined &&
      (run.source !== "synthetic" || run.checkoutFiles !== undefined ||
        run.images !== undefined || run.reviewComments !== undefined ||
        run.clipboard !== undefined || run.upload !== undefined ||
        run.attachmentOffset !== undefined || run.mode !== undefined ||
        run.model !== undefined || run.directory !== undefined)) ||
    (run.description !== undefined &&
      (run.source !== "synthetic" ||
        !isCodeInputDescription(run.description))) ||
    (run.metadata !== undefined && !isCodeInputMetadata(run.metadata))
  ) {
    throw new CodePromptQueueError(
      "The queued prompt does not match this Code session.",
    );
  }
  const promptSkill = parsePromptSkillReference(run.promptSkill);
  const promptSkills = parsePromptSkillReferences(run.promptSkills);
  if (run.promptSkill !== undefined || run.promptSkills !== undefined) {
    const text = codePromptText({ ...run, prompt: run.prompt }).text;
    if (
      run.source !== undefined ||
      (run.promptSkill !== undefined && run.promptSkills !== undefined) ||
      (run.promptSkill !== undefined && !promptSkill) ||
      (run.promptSkills !== undefined && !promptSkills) ||
      (promptSkill && !hasPromptSkillMention(text, promptSkill.id)) ||
      (promptSkills && mentionedSkills(promptSkills, text).length !== promptSkills.length)
    ) {
      throw new CodePromptQueueError("Choose an approved skill from the Code composer.");
    }
  }
  let checkoutFiles;
  let images;
  let reviewComments;
  try {
    checkoutFiles = parseCheckoutFileReferences(run.checkoutFiles);
    images = parseCodeImages(run.images);
    reviewComments = parseCodeReviewComments(run.reviewComments);
    if (
      (!hasCodePromptInput(run.prompt, images) && !reviewComments.length) ||
      checkoutFiles.length + images.length + reviewComments.length >
        MAX_CHAT_ATTACHMENTS
    ) {
      throw new CheckoutReferenceError(
        "Enter a prompt or attach an image. Use up to 16 attachments.",
      );
    }
  } catch (error) {
    if (error instanceof CheckoutReferenceError) {
      throw new CodePromptQueueError(error.message);
    }
    throw error;
  }
  return {
    action: "run" as const,
    project: scope.project,
    worktree: scope.worktree,
    session,
    requestId: id,
    prompt: run.prompt,
    ...(promptSkill && { promptSkill }),
    ...(promptSkills && { promptSkills }),
    ...(checkoutFiles.length && { checkoutFiles }),
    ...(images.length && { images }),
    ...(reviewComments.length && { reviewComments }),
    ...(run.clipboard !== undefined && { clipboard: run.clipboard }),
    ...(run.upload !== undefined && { upload: run.upload }),
    ...(typeof run.attachmentOffset === "number" &&
      { attachmentOffset: run.attachmentOffset }),
    ...(run.mode !== undefined && { mode: run.mode }),
    ...(run.directory !== undefined && { directory: run.directory }),
    ...(run.model !== undefined && { model: run.model }),
    ...(run.source === "synthetic" && { source: "synthetic" as const }),
    ...(typeof run.description === "string" &&
      { description: run.description }),
    ...(run.metadata !== undefined &&
      { metadata: run.metadata as Record<string, unknown> }),
  };
}

export type CodeQueuedRun = ReturnType<typeof parseRun>;

function publicRun({ images, checkoutFiles, reviewComments, prompt, attachmentOffset, ...run }: CodeQueuedRun) {
  let visiblePrompt: string | undefined;
  let visibleOffset: number | undefined;
  if (typeof prompt === "string") {
    const { text, attachment } = codePromptText({ prompt, upload: run.upload, attachmentOffset });
    if (attachment) {
      const visible = redactCredentialText(text);
      visibleOffset = attachmentOffset === undefined ? undefined : visible.length;
      visiblePrompt = visible + codeTextUploadSuffix(redactCredentialText(attachment.name));
    } else {
      visiblePrompt = run.upload ? "" : redactCredentialText(text);
    }
  }
  return {
    ...run,
    ...(visiblePrompt !== undefined && { prompt: visiblePrompt }),
    ...(visibleOffset !== undefined && { attachmentOffset: visibleOffset }),
    ...(checkoutFiles && {
      checkoutFiles: checkoutFiles.map((reference) => ({ ...reference, path: redactCredentialText(reference.path) })),
    }),
    ...(reviewComments && {
      reviewComments: reviewComments.map((comment) => ({
        ...comment, path: redactCredentialText(comment.path), text: redactCredentialText(comment.text),
      })),
    }),
    ...(images?.length && {
      imagePreviews: chatAttachments(images).map((image) => ({ ...image, name: redactCredentialText(image.name) })),
    }),
  };
}

const draftCapacityLimits: CodeDraftCapacity = {
  imageBytes: MAX_IMAGE_BYTES,
  textChars: CODE_DRAFT_TEXT_CHARS,
  promptChars: CODE_PROMPT_CHARS,
};

function validDraftCapacity(value: unknown): value is CodeDraftCapacity {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const record = value as Record<string, unknown>;
  return Object.entries(draftCapacityLimits).every(([key, limit]) => {
    const capacity = record[key];
    return typeof capacity === "number" && Number.isSafeInteger(capacity) && capacity >= 0 && capacity <= limit;
  });
}

function checkDraftCapacity(draft: CodeQueuedDraft, capacity: CodeDraftCapacity) {
  const upload = restorableCodeTextUpload(draft.attachment);
  if (draft.attachment && !upload) {
    throw new CodePromptQueueError("The queued text upload exceeds the draft attachment limit.");
  }
  const suffix = upload ? codeTextUploadSuffix(upload.name, upload.contents) : "";
  if (draft.text.length > capacity.textChars || draft.text.length + suffix.length > capacity.promptChars) {
    throw new CodePromptQueueError("Shorten the current draft before returning this prompt.");
  }
  if ((draft.images ?? []).reduce((total, image) => total + attachmentBytes(image), 0) > capacity.imageBytes) {
    throw new CodePromptQueueError("The returned images exceed the draft's available image space.");
  }
}

export function relocateCodePromptQueue(
  raw: string,
  source: Scope,
  destination: Scope,
  session: string,
) {
  const record = JSON.parse(raw);
  if (record.withdrawal) {
    throw new CodePromptQueueError("Finish or clear the pending draft return before moving the session.");
  }
  if (!Array.isArray(record.items) || !Array.isArray(record.consumed)) {
    throw new CodePromptQueueError("The Code prompt queue could not be moved.");
  }
  return {
    ...record,
    items: record.items.map(
      (item: { id: string; value: unknown; version?: number }) => {
        const entry = parseRun(item.value, source, session, item.id);
        return { ...item, value: { ...entry, worktree: destination.worktree } };
      },
    ) as { id: string; value: ReturnType<typeof parseRun> }[],
  };
}

/** The admission receipt for this workspace (see code_turn_admission.ts). */
const requestReceiptKey = (channelPrefix: string, id: string) =>
  "coding-request:" + channelPrefix + id;

interface SteerReceipt {
  readonly session: string;
  readonly outcome: string;
  readonly steered?: true;
  readonly cancelled?: true;
  readonly version?: number;
}

async function readSteer(storage: StorageProvider, pointer: string) {
  const raw = await storage.get(pointer);
  const receipt = raw === null ? undefined : JSON.parse(raw) as SteerReceipt;
  return receipt?.steered ? { raw: raw!, receipt } : undefined;
}

/** Return an undelivered hand-off to the queue, exactly as it was before. */
async function releaseSteer(
  storage: StorageProvider,
  pointer: string,
  raw: string,
) {
  return await storage.compareAndSetBatch?.([
    { key: pointer, expected: raw, value: null },
  ]) === true;
}

/**
 * Settle steering hand-offs no running turn in this process holds. Delivery
 * consumes the entry, saves its user message, and completes its receipt in
 * one write. A steer still queued stays available for normal admission.
 * Runs under the session queue lock.
 */
async function recoverSteers(
  storage: StorageProvider,
  channelPrefix: string,
  channel: string,
  live: (id: string) => boolean,
) {
  const queue = conversationPromptQueue(storage);
  for (const { id } of await queue.list(channel)) {
    if (live(id)) continue;
    const pointer = requestReceiptKey(channelPrefix, id);
    const steer = await readSteer(storage, pointer);
    if (!steer || channelPrefix + steer.receipt.session !== channel) continue;
    if (steer.receipt.cancelled) {
      await queue.cancel(channel, id);
      if (steer.receipt.outcome === "pending" &&
        !await storage.compareAndSet?.(pointer, steer.raw, stoppedSteerReceipt(steer.receipt))) {
        throw new CodePromptQueueError(queuedPromptChanged);
      }
      continue;
    }
    if (steer.receipt.outcome !== "pending") continue;
    if (!await releaseSteer(storage, pointer, steer.raw)) {
      throw new CodePromptQueueError(queuedPromptChanged);
    }
  }
}

/**
 * A steer this turn attempted to commit (or committed) at a model boundary
 * and has not yet handed to the model. It keeps the exact queue entry, so an
 * undelivered commit can return to the queue unchanged. The running turn
 * owns the map; an id leaves it once its text is passed to the model loop.
 */
export interface HeldCodeSteer {
  readonly item: { id: string; value: CodeQueuedRun; version?: number };
  readonly position: number;
  readonly runtime: string;
}

/** This steer's committed owner message in the runtime conversation, if any. */
async function committedSteer(
  storage: StorageProvider,
  messages: MessageStore,
  runtime: string,
  id: string,
) {
  const row = (await messages.loadSession(runtime)).find((record) =>
    record.role === "user" && record.queuedPromptId === id
  );
  if (!row) return;
  const key = convRecordKey(runtime, row.sequence);
  const raw = await storage.get(key);
  if (raw === null) return;
  const stored = deserialiseConvRecord(raw);
  return stored.message_id === row.message_id &&
      stored.queuedPromptId === id && stored.role === "user" &&
      typeof stored.content === "string"
    ? { key, raw, content: stored.content }
    : undefined;
}

/**
 * Undo one committed steer the model never received: in one write, remove
 * its owner message, put the exact entry back where it was, and release the
 * receipt so normal admission can run it. Any concurrent change, or a queue
 * that is now full, leaves the commit as it is.
 */
async function undoSteer(
  storage: StorageProvider,
  messages: MessageStore,
  channel: string,
  pointer: string,
  raw: string,
  held: HeldCodeSteer,
) {
  if (!storage.compareAndSetBatch) return false;
  const record = await committedSteer(
    storage,
    messages,
    held.runtime,
    held.item.id,
  );
  if (!record) return false;
  const queued = await storage.get(promptQueueKey(channel));
  const restored = restoreConsumedPrompt(queued, held.item, held.position);
  if (!restored) return false;
  const sessionKey = "session-id:" + channel;
  const binding = await publishedProjectSession(storage, sessionKey);
  if (!binding) return false;
  const owner = JSON.parse(binding);
  if (owner.id !== held.runtime || owner.archived) return false;
  return await storage.compareAndSetBatch([
    { key: sessionKey, expected: binding, value: binding },
    { key: promptQueueKey(channel), expected: queued, value: restored },
    { key: pointer, expected: raw, value: null },
    { key: record.key, expected: record.raw, value: null },
  ]) === true;
}

/**
 * At a model boundary of the running turn, consume each steered entry that is
 * still the exact entry the owner steered. Persist the owner message with
 * the receipt and return the same text for the live model request. An entry
 * the owner cancelled or cleared is not delivered. One that changed or no longer passes the input
 * policy returns to the queue.
 *
 * `delivered` entries are committed but still held: the caller passes their
 * text to the model and only then drops them from `held` and its hand-offs.
 * If the turn stops first, `releaseCodeQueueSteers` undoes them. A commit
 * whose acknowledgment was lost is recognised from its receipt at the next
 * boundary and its saved text is passed then, without a second message.
 * `settled` lists hand-offs the turn no longer holds; the rest wait for a
 * later boundary. A storage failure leaves the entry held and its stored
 * state decides at the next boundary; it never fails the turn.
 */
export async function deliverCodeQueueSteers(
  storage: StorageProvider,
  messages: MessageStore,
  scope: Scope,
  session: string,
  runtime: string,
  ids: readonly string[],
  check: (run: CodeQueuedRun) => void,
  current: () => boolean,
  held: Map<string, HeldCodeSteer> = new Map(),
) {
  const channel = scope.channelPrefix + session;
  return await navigator.locks.request(
    codePromptQueueLock(channel),
    async () => {
      const delivered: { id: string; text: string }[] = [];
      const settled: string[] = [];
      const settle = (id: string) => {
        held.delete(id);
        settled.push(id);
      };
      const sessionPointer = "session-id:" + channel;
      const bound = async () => {
        const binding = await publishedProjectSession(storage, sessionPointer);
        const saved = binding &&
          JSON.parse(binding) as { id: string; archived?: boolean };
        return binding && saved && saved.id === runtime && !saved.archived
          ? binding
          : undefined;
      };
      for (const id of ids) {
        const pointer = requestReceiptKey(scope.channelPrefix, id);
        try {
          const steer = await readSteer(storage, pointer);
          if (
            !steer || steer.receipt.session !== session ||
            steer.receipt.cancelled
          ) {
            settle(id);
            continue;
          }
          if (steer.receipt.outcome === "completed") {
            // Committed by this turn, but its text never reached the model
            // (a lost acknowledgment, or a stop before hand-off).
            const kept = held.get(id);
            if (!kept || kept.runtime !== runtime) {
              settle(id);
              continue;
            }
            if (!current() || !await bound()) break;
            const record = await committedSteer(storage, messages, runtime, id);
            let text: string | undefined;
            try {
              const run = parseRun(kept.item.value, scope, session, id);
              check(run);
              text = codeQueuedSteerText(run);
            } catch {
              text = undefined;
            }
            if (record && text && record.content === text) {
              delivered.push({ id, text: record.content });
            } else {
              if (record) {
                await undoSteer(storage, messages, channel, pointer, steer.raw, kept);
              }
              settle(id);
            }
            continue;
          }
          if (steer.receipt.outcome !== "pending") {
            settle(id);
            continue;
          }
          const queued = await storage.get(promptQueueKey(channel));
          const consumed = consumePromptQueueEntry<CodeQueuedRun>(queued, id);
          if (!consumed) {
            settle(id);
            continue;
          }
          let text: string | undefined;
          try {
            if ((consumed.item.version ?? 0) !== steer.receipt.version) {
              throw new CodePromptQueueError(queuedPromptChanged);
            }
            const run = parseRun(consumed.item.value, scope, session, id);
            check(run);
            text = codeQueuedSteerText(run);
          } catch {
            text = undefined;
          }
          if (!text) {
            await releaseSteer(storage, pointer, steer.raw);
            settle(id);
            continue;
          }
          if (!current()) break;
          const completed = JSON.stringify({
            ...steer.receipt,
            outcome: "completed",
          });
          const binding = await bound();
          if (!binding) break;
          // Kept before the write: if its acknowledgment is lost, the stored
          // receipt shows whether it committed.
          held.set(id, {
            item: consumed.item,
            position: consumed.position,
            runtime,
          });
          const committed = await messages.appendWithMutations?.({
            session_id: runtime,
            role: "user",
            content: text,
            classification: scope.classification,
            queuedPromptId: id,
          }, [
            { key: sessionPointer, expected: binding, value: binding },
            { key: promptQueueKey(channel), expected: queued, value: consumed.value },
            { key: pointer, expected: steer.raw, value: completed },
          ], current);
          if (committed) delivered.push({ id, text });
          else held.delete(id);
        } catch {
          // Storage failed before this entry was settled. It stays held:
          // its receipt still decides whether it committed.
          break;
        }
      }
      return { delivered, settled };
    },
  );
}

/**
 * Release one pending steer the completed turn never took and keep it the
 * next input, ahead of ordinary waiting prompts (upstream SessionInbox
 * `plan`: steers go first). In one write its receipt is released and the
 * exact entry, at the version the owner steered, moves directly after any
 * leading entry already claimed by its own turn (it has an admission
 * receipt) or promoted earlier in this release. The live, unarchived session
 * binding fences the write. False changes nothing, so the caller falls back
 * to the plain release.
 */
async function promoteSteer(
  storage: StorageProvider,
  channelPrefix: string,
  channel: string,
  id: string,
  pointer: string,
  raw: string,
  version: number | undefined,
  promoted: ReadonlySet<string>,
) {
  if (
    !storage.compareAndSetBatch || typeof version !== "number" ||
    !Number.isSafeInteger(version)
  ) return false;
  const key = promptQueueKey(channel);
  const queued = await storage.get(key);
  const fenced = new Set<string>();
  for (const entry of pendingPromptIds(queued)) {
    if (entry === id) break;
    if (
      !promoted.has(entry) &&
      await storage.get(requestReceiptKey(channelPrefix, entry)) === null
    ) break;
    fenced.add(entry);
  }
  const value = promotePromptQueueEntry<CodeQueuedRun>(
    queued,
    id,
    version,
    fenced,
  );
  if (value === undefined) return false;
  const sessionKey = "session-id:" + channel;
  const binding = await publishedProjectSession(storage, sessionKey);
  if (!binding || JSON.parse(binding).archived) return false;
  return await storage.compareAndSetBatch([
    { key: sessionKey, expected: binding, value: binding },
    { key, expected: queued, value },
    { key: pointer, expected: raw, value: null },
  ]) === true;
}

/**
 * The turn ended: undelivered hand-offs return to the queue unchanged,
 * including any committed at a boundary but never passed to the model.
 * When the turn completed normally (`promote`), a steer it never took stays
 * the next input, ahead of ordinary waiting prompts, in steering order of
 * the queue. A stopped or failed turn, a cancelled steer, a changed entry, a
 * changed session, and restart recovery keep the plain release.
 */
export async function releaseCodeQueueSteers(
  storage: StorageProvider,
  channelPrefix: string,
  session: string,
  close: () => readonly string[],
  held: ReadonlyMap<string, HeldCodeSteer> = new Map(),
  messages?: MessageStore,
  shouldPromote = () => true,
) {
  const channel = channelPrefix + session;
  await navigator.locks.request(
    codePromptQueueLock(channel),
    async () => {
      const promote = shouldPromote();
      let failure: unknown;
      const ids = [...close()];
      // Promote in queue order so steers keep their relative order.
      if (promote) {
        try {
          const order = pendingPromptIds(
            await storage.get(promptQueueKey(channel)),
          );
          const rank = (id: string) => {
            const index = order.indexOf(id);
            return index < 0 ? order.length : index;
          };
          ids.sort((a, b) => rank(a) - rank(b));
        } catch (error) {
          failure ??= error;
        }
      }
      const promoted = new Set<string>();
      for (const id of ids) {
        try {
          const pointer = requestReceiptKey(channelPrefix, id);
          const steer = await readSteer(storage, pointer);
          if (
            steer?.receipt.session !== session || steer.receipt.cancelled
          ) continue;
          const kept = held.get(id);
          if (steer.receipt.outcome === "pending") {
            if (
              promote && failure === undefined &&
              await promoteSteer(
                storage,
                channelPrefix,
                channel,
                id,
                pointer,
                steer.raw,
                steer.receipt.version,
                promoted,
              )
            ) {
              promoted.add(id);
            } else {
              await releaseSteer(storage, pointer, steer.raw);
            }
          } else if (
            steer.receipt.outcome === "completed" && kept && messages
          ) {
            await undoSteer(storage, messages, channel, pointer, steer.raw, kept);
          }
        } catch (error) {
          failure ??= error;
        }
      }
      if (failure !== undefined) throw failure;
    },
  );
}

/**
 * Where a steering hand-off stands now: still held by or delivered to its
 * running turn, or no longer handed to it (back in the queue, cancelled or
 * gone).
 */
export async function codeQueueSteerState(
  storage: StorageProvider,
  channelPrefix: string,
  session: string,
  id: string,
) {
  const steer = await readSteer(storage, requestReceiptKey(channelPrefix, id));
  return steer && steer.receipt.session === session && !steer.receipt.cancelled &&
      (steer.receipt.outcome === "pending" ||
        steer.receipt.outcome === "completed")
    ? "accepted" as const
    : "released" as const;
}

function codeQueueDelivery(storage: StorageProvider, messages: MessageStore, channel: string) {
  return conversationQueueDelivery(conversationPromptQueue(storage), channel, async () => {
    const raw = await publishedProjectSession(storage, "session-id:" + channel);
    const runtime = raw && JSON.parse(raw).id;
    return typeof runtime === "string" && uuid.test(runtime) ? await messages.loadSession(runtime) : [];
  }, () => true);
}

export function codeQueuedPromptDelivered(
  storage: StorageProvider,
  messages: MessageStore,
  channel: string,
  id: string,
) {
  return codeQueueDelivery(storage, messages, channel).delivered(id);
}

export async function readQueuedCodeRun(
  storage: StorageProvider,
  scope: Scope,
  session: string,
  id: string,
  current: () => boolean,
  claim?: (run: ReturnType<typeof parseRun>) => Promise<void>,
  steering: (id: string) => boolean = () => true,
) {
  const channel = scope.channelPrefix + session;
  return await navigator.locks.request(
    codePromptQueueLock(channel),
    async () => {
      await recoverSteers(storage, scope.channelPrefix, channel, steering);
      const items = await conversationPromptQueue<ReturnType<typeof parseRun>>(
        storage,
        current,
      ).list(channel);
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return;
      if (index !== 0) {
        throw new CodePromptQueueError(
          "An earlier Code prompt is still queued.",
        );
      }
      const raw = await publishedProjectSession(
        storage,
        "session-id:" + channel,
      );
      if (!raw || JSON.parse(raw).archived) {
        throw new CodePromptQueueError(
          "Choose an existing Code session.",
        );
      }
      const run = parseRun(items[0].value, scope, session, id);
      if (!current()) {
        throw new CodePromptQueueError("The Code session changed.");
      }
      await claim?.(run);
      return run;
    },
  );
}

export async function settleCodeQueuedPrompt(
  storage: StorageProvider,
  messages: MessageStore,
  channel: string,
  id: string,
) {
  await navigator.locks.request(codePromptQueueLock(channel), async () => {
    await codeQueueDelivery(storage, messages, channel).settle(id);
  });
}

/** No waiting entry and no pending draft return. Pure: nothing is written. */
export function emptyCodePromptQueue(raw: string | null) {
  if (raw === null) return true;
  const { items, pendingWithdrawal } = clearPromptQueueEntries(raw);
  return !items.length && pendingWithdrawal === undefined;
}

export async function handleCodePromptQueue(options: {
  readonly request: Readonly<Record<string, unknown>>;
  readonly scope: Scope;
  readonly storage: StorageProvider;
  readonly messages: MessageStore;
  readonly current: () => boolean;
  readonly reauthorize: () => Promise<void>;
  readonly isActive: (id: string) => boolean;
  readonly cancelAdmission?: (id: string, session: string) => Promise<boolean>;
  readonly checkInput: (clipboard: boolean, upload: boolean) => void;
  /** Check the live checkout for structured owner data before each disclosure. */
  readonly authorizeDraftContext?: (draft: CodeQueuedDraft, channel: string) => Promise<void>;
  /** Runs under the session queue lock before an add, after authorization. */
  readonly beforeAdd?: (
    queueId: string,
    queue: ReturnType<typeof conversationPromptQueue<CodeQueuedRun>>,
  ) => Promise<void>;
  /** Whether a running turn in this process holds this steering hand-off. */
  readonly steering?: (id: string) => boolean;
  /**
   * Hand one validated entry at its version to this connection's running
   * turn of the session; false when no such turn can take guidance.
   */
  readonly steer?: (id: string, version: number) => Promise<boolean>;
  readonly sendNow?: {
    readonly canCommit: (id: string) => Promise<boolean>;
    readonly committed: (id: string) => void;
  };
}) {
  const {
    request,
    scope,
    storage,
    messages,
    current,
    reauthorize,
    checkInput,
    authorizeDraftContext,
    isActive,
    cancelAdmission,
    beforeAdd,
    steering = () => true,
    steer,
    sendNow,
  } = options;
  const session = request.session;
  if (typeof session !== "string" || !uuid.test(session)) {
    throw new CodePromptQueueError("Choose an existing Code session.");
  }
  const channel = scope.channelPrefix + session;
  return await navigator.locks.request(
    codePromptQueueLock(channel),
    async () => {
      await reauthorize();
      const raw = await publishedProjectSession(
        storage,
        "session-id:" + channel,
      );
      const saved = raw ? JSON.parse(raw) : null;
      if (
        !saved || saved.archived || typeof saved.id !== "string" ||
        !uuid.test(saved.id)
      ) {
        throw new CodePromptQueueError("Choose an existing Code session.");
      }
      const records = await messages.loadSession(saved.id);
      if (
        records.some(({ classification }) =>
          !canFlowTo(classification, scope.classification)
        )
      ) {
        // A protected history never discloses or changes a scoped entry. A
        // passive list only reports a stored queue with nothing waiting and
        // no pending draft return as empty; it reads and writes nothing else.
        if (
          request.operation === "list" &&
          emptyCodePromptQueue(await storage.get(promptQueueKey(channel))) &&
          current()
        ) return { items: [], restrictedHistory: true as const };
        throw new CodePromptQueueError(
          "The Code conversation is unavailable at this classification.",
        );
      }

      const delivered = deliveredPromptIds(records);
      await recoverSteers(storage, scope.channelPrefix, channel, steering);
      const queue = conversationPromptQueue<ReturnType<typeof parseRun>>(
        storage,
        current,
      );
      const queueId = typeof request.queueId === "string"
        ? request.queueId.toLowerCase()
        : request.queueId;
      if (request.operation === "cancel") {
        if (typeof queueId !== "string" || !uuid.test(queueId)) {
          throw new CodePromptQueueError("Choose a queued Code prompt.");
        }
        if (request.withdrawalId !== undefined) {
          const { version, withdrawalId, acknowledge, includeContext, capacity } = request;
          if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 ||
            typeof withdrawalId !== "string" || !uuid.test(withdrawalId) ||
            acknowledge !== undefined && acknowledge !== true ||
            includeContext !== undefined && typeof includeContext !== "boolean" ||
            capacity !== undefined && (includeContext !== true || !validDraftCapacity(capacity)) ||
            !storage.compareAndSetBatch) {
            throw new CodePromptQueueError("The prompt cannot be returned to the draft.");
          }
          const key = promptQueueKey(channel);
          const queued = await storage.get(key);
          const withdrawal = preparePromptWithdrawal<CodeQueuedRun>(
            queued, queueId, version, withdrawalId, acknowledge === true,
          );
          if (withdrawal.status === "busy" || withdrawal.status === "changed") {
            return { withdrawal: withdrawal.status };
          }
          let draft: CodeQueuedDraft | undefined;
          const admission = requestReceiptKey(scope.channelPrefix, queueId);
          if (withdrawal.status === "returned") {
            const run = parseRun(withdrawal.item.value, scope, session, queueId);
            const plain = !!codeQueuedDraftText(run);
            if (!plain && (includeContext !== true || !authorizeDraftContext)) {
              return { withdrawal: "changed" };
            }
            draft = codeQueuedDraft(run);
            if (!draft) return { withdrawal: "changed" };
            if (withdrawal.value && (isActive(queueId) ||
              await storage.get(admission) !== null ||
              delivered.has(queueId))) {
              return { withdrawal: "changed" };
            }
            checkInput(
              draft.clipboard || !!draft.reviewComments?.some(({ clipboard }) => clipboard),
              !!draft.attachment || !!draft.images?.length,
            );
            const fields = [
              draft.text,
              draft.attachment?.suffix,
              draft.attachment?.name,
              ...(draft.checkoutFiles ?? []).map(({ path }) => path),
              ...(draft.reviewComments ?? []).flatMap(({ path, text }) => [path, text]),
              ...(draft.images ?? []).map(({ name }) => name),
            ];
            if (fields.some((text) => text !== undefined && redactCredentialText(text) !== text)) {
              throw new CodePromptQueueError("The queued input cannot be disclosed in the draft.");
            }
            if (includeContext === true) checkDraftCapacity(draft, capacity ?? draftCapacityLimits);
            validateCodeImages(draft.images ?? [], scope.classification);
            if (!plain) await authorizeDraftContext?.(draft, channel);
          }
          await reauthorize();
          if (!current() || !raw ||
            await publishedProjectSession(storage, "session-id:" + channel) !== raw ||
            !current()) throw new CodePromptQueueError(queuedPromptChanged);
          if (draft) {
            checkInput(
              draft.clipboard || !!draft.reviewComments?.some(({ clipboard }) => clipboard),
              !!draft.attachment || !!draft.images?.length,
            );
          }
          if (withdrawal.value && !await storage.compareAndSetBatch([
            { key: "session-id:" + channel, expected: raw, value: raw },
            { key, expected: queued, value: withdrawal.value },
            ...(withdrawal.status === "returned" ? [{
              key: admission, expected: null,
              value: JSON.stringify({ session, outcome: "stopped", queued: true, cancelled: true }),
            }] : []),
          ])) throw new CodePromptQueueError(queuedPromptChanged);
          return { withdrawal: withdrawal.status, ...(draft && { draft }) };
        }
        if (!(await queue.list(channel)).some(({ id }) => id === queueId)) {
          return { cancelled: false };
        }
        if (
          isActive(queueId) ||
          (cancelAdmission && !await cancelAdmission(queueId, session))
        ) {
          throw new CodePromptQueueError(
            "Stop the active Code prompt before cancelling it.",
          );
        }
        return { cancelled: await queue.cancel(channel, queueId) };
      }
      if (request.operation === "clear") {
        const { discardWithdrawal } = request;
        if (discardWithdrawal !== undefined &&
          (typeof discardWithdrawal !== "string" || !uuid.test(discardWithdrawal))) {
          throw new CodePromptQueueError("Choose a valid pending draft return.");
        }
        const queueKey = promptQueueKey(channel);
        const queued = await storage.get(queueKey);
        if (!queued) return { items: [] };
        const clear = clearPromptQueueEntries(queued, discardWithdrawal);
        if (discardWithdrawal && clear.pendingWithdrawal) {
          throw new CodePromptQueueError("The pending draft return changed. Review it before clearing the queue.");
        }
        const receipts = [];
        for (const { id } of clear.items) {
          const pointer = requestReceiptKey(scope.channelPrefix, id);
          const steer = await readSteer(storage, pointer);
          if (steer?.receipt.session !== session || steer.receipt.outcome !== "pending") continue;
          receipts.push({ key: pointer, expected: steer.raw, value: stoppedSteerReceipt(steer.receipt) });
        }
        const pending = clear.pendingWithdrawal ? { pendingWithdrawal: clear.pendingWithdrawal } : {};
        if (!receipts.length && !clear.discarded) {
          return { items: await queue.clear(channel), ...pending };
        }
        await reauthorize();
        if (!current() || !await storage.compareAndSetBatch?.([
          ...(clear.discarded ? [{ key: "session-id:" + channel, expected: raw, value: raw }] : []),
          { key: queueKey, expected: queued, value: clear.value },
          ...receipts,
        ])) throw new CodePromptQueueError(queuedPromptChanged);
        return { items: [], ...pending };
      }
      const validate = (entry: unknown, id: unknown, strictImages = false) => {
        const run = parseRun(entry, scope, session, id);
        checkInput(
          run.clipboard === true ||
            !!run.reviewComments?.some(({ clipboard }) => clipboard),
          run.upload === true || !!run.images?.length,
        );
        validateCodeImages(
          run.images ?? [],
          scope.classification,
          strictImages,
        );
        return run;
      };
      // Saved input is checked again before disclosure or dequeue. Clearing
      // and cancellation return above without disclosing the removed input.
      const snapshot = await queue.snapshot(channel);
      for (const { id, value } of snapshot.items) {
        validate(value, id);
      }
      if (request.operation === "list") {
        return {
          items: snapshot.items.map((item) => ({ ...item, value: publicRun(item.value) })),
          ...(snapshot.pendingWithdrawal && { pendingWithdrawal: snapshot.pendingWithdrawal }),
        };
      }
      if (request.operation === "send_now") {
        const { version } = request;
        if (typeof queueId !== "string" || !uuid.test(queueId) ||
          typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 ||
          !sendNow || !storage.compareAndSetBatch || !raw ||
          snapshot.pendingWithdrawal || isActive(queueId) || delivered.has(queueId)) {
          throw new CodePromptQueueError(queuedPromptChanged);
        }
        const key = promptQueueKey(channel);
        const stored = await storage.get(key);
        const promoted = promotePromptQueueEntry<CodeQueuedRun>(stored, queueId, version, new Set());
        if (promoted === undefined) throw new CodePromptQueueError(queuedPromptChanged);
        await reauthorize();
        if (!await sendNow.canCommit(queueId) || !current() || !await storage.compareAndSetBatch([
          { key: "session-id:" + channel, expected: raw, value: raw },
          { key: requestReceiptKey(scope.channelPrefix, queueId), expected: null, value: null },
          { key, expected: stored, value: promoted },
        ])) throw new CodePromptQueueError(queuedPromptChanged);
        sendNow.committed(queueId);
        return { promoted: queueId };
      }
      if (request.operation === "steer") {
        const { version } = request;
        if (typeof queueId !== "string" || !uuid.test(queueId)) {
          throw new CodePromptQueueError("Choose a queued Code prompt.");
        }
        if (
          typeof version !== "number" || !Number.isSafeInteger(version) ||
          version < 0
        ) throw new CodePromptQueueError("Invalid queued prompt version.");
        // Exactly once needs the entry and its receipt to change together.
        if (!steer || !storage.compareAndSetBatch) {
          throw new CodePromptQueueError(
            "The running turn could not accept this guidance.",
          );
        }
        const item = (await queue.list(channel)).find(({ id }) =>
          id === queueId
        );
        // Only an entry that never started its own turn, at the version the
        // owner sees, is handed over.
        if (
          !item || (item.version ?? 0) !== version || isActive(queueId) ||
          delivered.has(queueId) ||
          await storage.get(requestReceiptKey(scope.channelPrefix, queueId)) !==
            null
        ) throw new CodePromptQueueError(queuedPromptChanged);
        if (!codeQueuedSteerText(item.value)) {
          throw new CodePromptQueueError(
            "Only a queued plain text prompt can steer the running turn.",
          );
        }
        if (!await steer(queueId, version)) {
          throw new CodePromptQueueError(
            "The running turn could not accept this guidance.",
          );
        }
        return { steered: queueId };
      }
      if (
        request.operation === "edit" && typeof queueId === "string" &&
        (await readSteer(
          storage,
          requestReceiptKey(scope.channelPrefix, queueId),
        ))?.receipt.outcome === "pending"
      ) throw new CodePromptQueueError(queuedPromptChanged);
      if (request.operation === "move") {
        const { version, position, order } = request;
        if (typeof queueId !== "string" || !uuid.test(queueId)) {
          throw new CodePromptQueueError("Choose a queued Code prompt.");
        }
        if (
          typeof version !== "number" || !Number.isSafeInteger(version) ||
          version < 0
        ) throw new CodePromptQueueError("Invalid queued prompt version.");
        if (
          typeof position !== "number" || !Number.isSafeInteger(position) ||
          position < 0 || !Array.isArray(order) || order.length > 10 ||
          !order.every((id) => typeof id === "string" && uuid.test(id))
        ) throw new CodePromptQueueError("Invalid queued prompt position.");
        // An entry that was admitted, is running, or was delivered belongs to
        // its turn. Neither it nor the dispatching head it would displace moves.
        const claimed = async (id: string) =>
          isActive(id) ||
          delivered.has(id) ||
          // The admission receipt for this workspace (see code_turn_admission.ts).
          await storage.get("coding-request:" + scope.channelPrefix + id) !==
            null;
        // The order is compared in full below, so these checks cover the
        // head that is current under this lock.
        const observed = (order as string[]).map((id) => id.toLowerCase());
        if (
          await claimed(queueId) ||
          (position === 0 && observed.length > 0 && await claimed(observed[0]))
        ) throw new CodePromptQueueError(queuedPromptChanged);
        try {
          const items = await queue.move(
            channel,
            queueId,
            version,
            observed,
            position,
          );
          return {
            items: items.map((item) => ({ ...item, value: publicRun(item.value) })),
          };
        } catch (error) {
          if (
            error instanceof Error && [
              queuedPromptChanged,
              "Invalid queued prompt position.",
            ].includes(error.message)
          ) throw new CodePromptQueueError(error.message);
          throw error;
        }
      }
      if (
        request.operation === "take" && typeof queueId === "string" &&
        uuid.test(queueId) &&
        !delivered.has(queueId)
      ) {
        return { item: null };
      }
      if (
        request.operation === "add" && typeof queueId === "string" &&
        uuid.test(queueId)
      ) {
        await beforeAdd?.(queueId, queue);
        // An input already delivered to this conversation is never queued
        // again, even after its id left the bounded consumed list.
        if (
          delivered.has(queueId)
        ) {
          const items = await queue.list(channel);
          return { items: items.map((item) => ({ ...item, value: publicRun(item.value) })) };
        }
        if ((await queue.lookup(channel, queueId))?.state === "consumed") {
          throw new CodePromptQueueError("The queued input was cancelled. Use a new input ID.");
        }
      }
      try {
        const result = await applyPromptQueue(
          queue,
          channel,
          { ...request, queueId },
          (entry) => validate(entry, queueId, true),
          (value, entry) => {
            if (
              typeof queueId !== "string" || isActive(queueId) ||
              delivered.has(queueId)
            ) throw Error(queuedPromptChanged);
            // The first admission of synthetic input wins; it is not rewritten.
            if (value.source === "synthetic") {
              throw new CodePromptQueueError(
                "Synthetic Code input cannot be edited.",
              );
            }
            if (value.skill !== undefined || typeof value.prompt !== "string") {
              throw new CodePromptQueueError(
                "A queued skill cannot be edited. Clear it and select the skill again.",
              );
            }
            if (
              !entry || typeof entry !== "object" || !("text" in entry) ||
              typeof entry.text !== "string" ||
              ("clipboard" in entry && typeof entry.clipboard !== "boolean")
            ) throw new CodePromptQueueError("Supply a Code prompt to queue.");
            const text = entry.text.trim();
            const files = value.checkoutFiles ?? [];
            const removed = "removedCheckoutFiles" in entry
              ? entry.removedCheckoutFiles
              : [];
            if (
              !Array.isArray(removed) || removed.length > files.length ||
              !removed.every((index) =>
                Number.isSafeInteger(index) && index >= 0 &&
                index < files.length
              )
            ) {
              throw new CodePromptQueueError(
                "The queued checkout references changed.",
              );
            }
            const images = value.images ?? [];
            const removedImages = "removedImages" in entry
              ? entry.removedImages
              : [];
            if (
              !Array.isArray(removedImages) ||
              removedImages.length > images.length ||
              !removedImages.every((index) =>
                Number.isSafeInteger(index) && index >= 0 &&
                index < images.length
              )
            ) {
              throw new CodePromptQueueError("The queued images changed.");
            }
            const comments = value.reviewComments ?? [];
            const removedComments = "removedReviewComments" in entry
              ? entry.removedReviewComments
              : [];
            if (
              !Array.isArray(removedComments) ||
              removedComments.length > comments.length ||
              !removedComments.every((index) =>
                Number.isSafeInteger(index) && index >= 0 &&
                index < comments.length
              )
            ) {
              throw new CodePromptQueueError(
                "The queued review comments changed.",
              );
            }
            const { attachment } = codePromptText({ ...value, prompt: value.prompt });
            const promptSkills = value.promptSkills && mentionedSkills(value.promptSkills, text);
            return validate({
              ...value,
              prompt: text + (attachment?.suffix ?? ""),
              promptSkill: value.promptSkill && hasPromptSkillMention(text, value.promptSkill.id)
                ? value.promptSkill : undefined,
              promptSkills: promptSkills?.length ? promptSkills : undefined,
              reviewComments: comments.filter((_, index) =>
                !removedComments.includes(index)
              ),
              images: images.filter((_, index) =>
                !removedImages.includes(index)
              ),
              checkoutFiles: files.filter((_, index) =>
                !removed.includes(index)
              ),
              ...(attachment && { attachmentOffset: text.length }),
              ...("clipboard" in entry && entry.clipboard === true &&
                { clipboard: true }),
            }, queueId);
          },
        );
        if (result.items) {
          return {
            items: result.items.map((item) => ({
              ...item,
              value: publicRun(item.value),
            })),
          };
        }
        return {
          item: result.item
            ? { ...result.item, value: publicRun(result.item.value) }
            : null,
        };
      } catch (error) {
        if (error instanceof CodePromptQueueError) throw error;
        if (error instanceof CheckoutReferenceError) {
          throw new CodePromptQueueError(error.message);
        }
        if (
          error instanceof Error && [
            "Invalid queued prompt ID.",
            "Invalid queued prompt version.",
            queuedPromptChanged,
            "Unknown prompt queue operation.",
            "The prompt queue is full.",
          ].includes(error.message)
        ) throw new CodePromptQueueError(error.message);
        throw error;
      }
    },
  );
}
