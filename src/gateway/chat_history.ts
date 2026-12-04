/**
 * Chat history loading for Tidepool session restoration.
 *
 * Maps persisted ConversationRecords to the wire-format ChatHistoryEntry
 * consumed by Tidepool clients on reconnect.
 *
 * @module
 */

import { recordedFileChange } from "../core/conversation/file_change.ts";
import { maxClassification } from "../core/types/classification.ts";
import { previewableDocument } from "../core/image/document_processing.ts";
import { createLogger } from "../core/logger/mod.ts";
import { attachmentBytes, chatAttachments, MAX_IMAGE_BYTES } from "../core/image/content.ts";
import type {
  ConversationRecord,
  MessageStore,
} from "../core/conversation/mod.ts";
import type { ChatHistoryEntry } from "./chat_session_interface.ts";

const log = createLogger("chat-history");

/** Map a ConversationRecord to a wire-format ChatHistoryEntry, or null if not displayable. */
function mapRecordToHistoryEntry(
  record: ConversationRecord,
): ChatHistoryEntry | null {
  if (record.role !== "user" && record.role !== "assistant") return null;
  // Tool-requesting assistant turns carry no user-visible text — they exist
  // for trace export. Rendering them produces blank chat bubbles.
  if (record.tool_calls && record.tool_calls.length > 0) return null;
  const attachments = chatAttachments(record.multimodal_content ?? record.content, record.message_id);
  // Older trigger turns stored the formatted result without source metadata.
  const triggerSource = record.role === "user" && (record.triggerSource ??
    /^\[Trigger output loaded into context\]\nSource: ([^\n]+)\nClassification: (?:PUBLIC|INTERNAL|CONFIDENTIAL|RESTRICTED)\nFired at: /.exec(record.content)?.[1]);
  return {
    ...(triggerSource && { triggerSource, messageId: record.message_id }),
    role: record.role,
    ...(record.role === "assistant" && record.generatedImage && {generatedImageId: record.message_id}),
    text: record.content,
    ...(attachments.length && { attachments }),
    taint: record.classification,
    timestamp: new Date(record.timestamp).getTime(),
  };
}

/** Resolve the original bytes of a previewable attachment from the active conversation history. */
export async function loadChatPreviewSource(
  messageStore: MessageStore,
  sessionId: string,
  messageId: string,
  index: number,
) {
  const records = await messageStore.loadActive(sessionId);
  const record = records.find((entry) => entry.message_id === messageId);
  if (record?.role === "assistant" && record.generatedImage && index === 0) return {type: "base64" as const, ...record.generatedImage};
  if (record?.role !== "user") return;
  const block = record?.multimodal_content?.[index];
  if (!block || block.type === "text" || attachmentBytes(block) > MAX_IMAGE_BYTES) return;
  if (block.type === "image") return block.source;
  if (previewableDocument(block)) return { type: "base64" as const, media_type: "application/octet-stream", data: block.data };
}

/** Project just the visible messages from a context snapshot. */
export function chatHistoryEntries(records: readonly ConversationRecord[]): ChatHistoryEntry[] {
  const entries: ChatHistoryEntry[] = [];
  for (const record of records) {
    const entry = mapRecordToHistoryEntry(record);
    if (entry) entries.push(entry);
    if (record.role !== "tool_call") continue;
    const change = recordedFileChange(record.tool_name, record.content);
    const turn = entries.at(-1);
    if (change && turn) {
      entries[entries.length - 1] = {
        ...turn,
        taint: maxClassification(turn.taint ?? "PUBLIC", record.classification),
        fileChanges: [...(turn.fileChanges ?? []), change],
      };
    }
  }
  return entries;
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
