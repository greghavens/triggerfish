/**
 * Chat history loading for Tidepool session restoration.
 *
 * Maps persisted ConversationRecords to the wire-format ChatHistoryEntry
 * consumed by Tidepool clients on reconnect.
 *
 * @module
 */

import { reviewedDraftText } from "../core/types/chat_event.ts";
import { recordedFileChange } from "../core/conversation/file_change.ts";
import { canFlowTo, maxClassification, type ClassificationLevel } from "../core/types/classification.ts";
import { publicTranscriptText } from "../core/conversation/transcript_transfer.ts";
import { previewableDocument } from "../core/image/document_processing.ts";
import { createLogger } from "../core/logger/mod.ts";
import { attachmentBytes, chatAttachments, MAX_IMAGE_BYTES } from "../core/image/content.ts";
import type {
  ConversationRecord,
  MessageStore,
} from "../core/conversation/mod.ts";
import type { ChatHistoryEntry } from "./chat_session_interface.ts";

const log = createLogger("chat-history");

export function visibleChatHistoryMessage(record: ConversationRecord): boolean {
  return record.role === "user" ||
    (record.role === "assistant" && (!record.tool_calls?.length ||
      (record.toolProgress === true && !!record.content.trim())));
}

/** Project checkpoint text only when its saved provenance fits the reader's scope. */
export function visibleCompactionCheckpoints(
  records: readonly ConversationRecord[],
  classification: ClassificationLevel,
) {
  const available = new Set<string>();
  const checkpoints = new Map<string, string>();
  for (const record of records) {
    if (!canFlowTo(record.classification, classification)) continue;
    if (record.role === "compaction_summary") {
      const sources = record.compaction?.sourceMessageIds;
      if (!sources?.length || !sources.every((id) => available.has(id))) continue;
      const text = publicTranscriptText(record.role, record.content);
      if (!text.trim()) continue;
      checkpoints.set(record.message_id, text);
    }
    available.add(record.message_id);
  }
  return checkpoints;
}

/** Map a ConversationRecord to a wire-format ChatHistoryEntry, or null if not displayable. */
function mapRecordToHistoryEntry(
  record: ConversationRecord,
): ChatHistoryEntry | null {
  if ((record.role !== "user" && record.role !== "assistant") ||
    !visibleChatHistoryMessage(record)) return null;
  const attachments = chatAttachments(record.multimodal_content ?? record.content, record.message_id);
  // Older trigger turns stored the formatted result without source metadata.
  const triggerSource = record.role === "user" && (record.triggerSource ??
    /^\[Trigger output loaded into context\]\nSource: ([^\n]+)\nClassification: (?:PUBLIC|INTERNAL|CONFIDENTIAL|RESTRICTED)\nFired at: /.exec(record.content)?.[1]);
  return {
    messageId: record.message_id,
    ...(record.reviewRedirected && { reviewRedirected: true }),
    ...(record.toolProgress && { toolProgress: true }),
    ...(record.role === "assistant" && record.responseFeedback && { feedbackId: record.responseFeedback.id, sequence: record.sequence }),
    ...(triggerSource && { triggerSource }),
    role: record.workerResultId ? "assistant" : record.role,
    ...(record.role === "assistant" && record.generatedImage && {generatedImageId: record.message_id, sequence: record.sequence}),
    text: record.reviewRedirected ? reviewedDraftText(record.content) : record.content,
    ...(attachments.length && { attachments }),
    taint: record.classification,
    timestamp: new Date(record.timestamp).getTime(),
  };
}

/** Only a saved assistant message in the active conversation may refer to a cloud response. */
export async function loadChatFeedbackRef(
  messageStore: MessageStore,
  sessionId: string,
  messageId: string,
  sequence?: number,
) {
  const record = sequence !== undefined && messageStore.loadActiveRecord
    ? await messageStore.loadActiveRecord(sessionId, sequence, messageId)
    : (await messageStore.loadActive(sessionId)).find(entry => entry.message_id === messageId);
  return record?.role === "assistant" && !record.tool_calls?.length
    ? record.responseFeedback
    : undefined;
}

/** Resolve the original bytes of a previewable attachment from the active conversation history. */
export async function loadChatPreviewSource(
  messageStore: MessageStore,
  sessionId: string,
  messageId: string,
  index: number,
  sequence?: number,
) {
  const record = sequence !== undefined && messageStore.loadActiveRecord
    ? await messageStore.loadActiveRecord(sessionId, sequence, messageId)
    : (await messageStore.loadActive(sessionId)).find(entry => entry.message_id === messageId);
  if (record?.role === "assistant" && record.generatedImage && index === 0) return {type: "base64" as const, ...record.generatedImage};
  if (record?.role !== "user") return;
  const block = record?.multimodal_content?.[index];
  if (!block || block.type === "text" || attachmentBytes(block) > MAX_IMAGE_BYTES) return;
  if (block.type === "image") return block.source;
  if (previewableDocument(block)) return { type: "base64" as const, media_type: "application/octet-stream", data: block.data };
}

/** Project just the visible messages from a context snapshot. */
export function chatHistoryEntries(records: readonly ConversationRecord[], includeSequence = false): ChatHistoryEntry[] {
  const entries: ChatHistoryEntry[] = [];
  let changes: NonNullable<ChatHistoryEntry["fileChanges"]>[number][] = [];
  let changeLevel: ConversationRecord["classification"] = "PUBLIC";
  function attachTrailingReceipts() {
    // Legacy logs can put receipts after the assistant's final message.
    // Preserve that message's changes before advancing to the next user turn.
    const previous = entries.at(-1);
    if (!previous || previous.role !== "assistant" || !changes.length) return;
    entries[entries.length - 1] = {
      ...previous,
      fileChanges: [...(previous.fileChanges ?? []), ...changes],
      taint: maxClassification(previous.taint ?? "PUBLIC", changeLevel),
    };
  }
  for (const record of records) {
    if (record.role === "tool_call") {
      const change = recordedFileChange(record.tool_name, record.content);
      if (change) {
        changes.push(change);
        changeLevel = maxClassification(changeLevel, record.classification);
      }
      continue;
    }
    const entry = mapRecordToHistoryEntry(record);
    if (!entry) continue;
    if (entry.role === "user") attachTrailingReceipts();
    entries.push({
      ...entry,
      ...(includeSequence && { sequence: record.sequence }),
      ...(entry.role === "assistant" && changes.length && {
        taint: maxClassification(entry.taint ?? "PUBLIC", changeLevel),
        fileChanges: changes,
      }),
    });
    changes = [];
    changeLevel = "PUBLIC";
  }
  attachTrailingReceipts();
  return entries;
}

export interface ChatHistoryEdit {
  action: "resume" | "delete_response";
  messageId: string;
  headId: string;
}

export class ChatHistoryEditError extends Error {}

/** Under the turn lock, validate the displayed head before discarding newer turns and their tool records. */
export async function truncateChatHistory(
  store: MessageStore,
  sessionId: string,
  edit: ChatHistoryEdit,
  current: () => boolean,
  load: () => Promise<readonly ConversationRecord[]> = () => store.loadActive(sessionId),
) {
  const rows = (await load()).toSorted((a, b) => a.sequence - b.sequence);
  const visible = rows.filter(visibleChatHistoryMessage);
  const head = visible.at(-1);
  const index = visible.findIndex(row => row.message_id === edit.messageId);
  if (!head || head.message_id !== edit.headId || index < 0 || visible[index].toolProgress || (edit.action === "resume" && visible[index].reviewRedirected) ||
    (edit.action === "delete_response" && (head.role !== "assistant" || head.message_id !== edit.messageId))) {
    throw new ChatHistoryEditError("Chat history changed. Choose the message again.");
  }
  if (!current() || !store.truncateAfter) throw new ChatHistoryEditError("Chat history is unavailable.");
  let through = visible[index].sequence;
  if (edit.action === "delete_response") {
    through--;
    // Only discard this reply's contiguous tool exchange. Earlier records can
    // fall outside the resume window and must survive deleting the first visible reply.
    for (const row of rows.toReversed()) {
      if (row.sequence > through) continue;
      if (row.sequence !== through || (row.role !== "tool_call" && !row.tool_calls?.length && !row.reviewRedirected)) break;
      through--;
    }
  }
  await store.truncateAfter(sessionId, through);
  return {
    through,
    retainedMessageId: visible.findLast(row => row.sequence <= through)?.message_id,
    rows: rows.filter(row => row.sequence <= through),
  };
}

export async function editChatHistory(store: MessageStore, sessionId: string, edit: ChatHistoryEdit, current: () => boolean) {
  const { rows } = await truncateChatHistory(store, sessionId, edit, current);
  return chatHistoryEntries(rows);
}

/** Load persisted chat history and map to wire-format entries for Tidepool clients. */
export async function loadChatHistoryEntries(
  messageStore: MessageStore,
  sessionId: string,
): Promise<readonly ChatHistoryEntry[]> {
  try {
    const records = await messageStore.loadActive(sessionId);
    return chatHistoryEntries(records);
  } catch (err: unknown) {
    log.warn("Chat history load failed for session restoration", {
      operation: "loadChatHistoryEntries",
      sessionId,
      err,
    });
    return [];
  }
}
