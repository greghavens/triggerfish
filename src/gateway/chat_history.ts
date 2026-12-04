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
  return {
    role: record.role,
    text: record.content,
    ...(attachments.length && { attachments }),
    taint: record.classification,
    timestamp: new Date(record.timestamp).getTime(),
  };
}

/** Resolve an original image from the active conversation history. */
export async function loadChatImage(
  messageStore: MessageStore,
  sessionId: string,
  messageId: string,
  index: number,
) {
  const records = await messageStore.loadActive(sessionId);
  const record = records.find((entry) => entry.role === "user" && entry.message_id === messageId);
  const image = record?.multimodal_content?.[index];
  if (image?.type === "image" && attachmentBytes(image) <= MAX_IMAGE_BYTES) return image.source;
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
