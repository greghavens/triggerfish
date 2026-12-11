/**
 * Creates a conversation branch and derives its title.
 *
 * @module
 */

import type { ConversationRecord } from "./conversation_types.ts";
import { chatMessageText } from "../image/content.ts";
import { redactCredentialText } from "../logger/redactor.ts";
import type { StorageProvider } from "../storage/provider.ts";
import {
  type ClassificationLevel,
  maxClassification,
} from "../types/classification.ts";
import {
  convRecordKey,
  convSessionIndexKey,
  serialiseConvRecord,
} from "./conversation_serde.ts";

/** Restores exact IDs and order under a fresh, unpublished runtime session. */
export async function stageConversationRecords(
  records: readonly Omit<ConversationRecord, "session_id">[],
  sessionId: string,
  stage: (key: string, value: string) => Promise<void>,
) {
  let lastSequence = -1;
  for (const record of records) {
    await stage(convRecordKey(sessionId, record.sequence), serialiseConvRecord({
      ...record,
      session_id: sessionId,
    }));
    lastSequence = Math.max(lastSequence, record.sequence);
  }
  await stage(convSessionIndexKey(sessionId), JSON.stringify({ lastSequence }));
}

/** Copy native transcript rows under an unpublished runtime session ID. */
export async function stageConversationPrefix(
  prefix: readonly ConversationRecord[],
  sessionId: string,
  stage: (key: string, value: string) => Promise<void>,
) {
  let taint: ClassificationLevel = "PUBLIC";
  let lastSequence = -1;
  const ids = new Map(
    prefix.map((record) => [record.message_id, crypto.randomUUID()]),
  );
  for (const source of prefix) {
    lastSequence = Math.max(lastSequence, source.sequence);
    taint = maxClassification(taint, source.classification);
    const { managedTranscriptIdentity: _authorization, ...fields } = source;
    const copy = {
      ...fields,
      session_id: sessionId,
      message_id: ids.get(source.message_id)!,
      ...(source.compaction && {
        compaction: {
          throughSequence: source.compaction.throughSequence,
          sourceMessageIds: source.compaction.sourceMessageIds.flatMap((id) =>
            ids.get(id) ?? []
          ),
        },
      }),
    };
    await stage(
      convRecordKey(sessionId, source.sequence),
      serialiseConvRecord(copy),
    );
  }
  await stage(
    convSessionIndexKey(sessionId),
    JSON.stringify({ lastSequence }),
  );
  return taint;
}

/** The owner's chat history can display this excerpt at the classification of its source. */
export function branchTitle(boundary: ConversationRecord): string {
  const content = chatMessageText(
    boundary.multimodal_content ?? boundary.content,
  );
  const line =
    redactCredentialText(content).replace(/[\s\p{Cc}]+/gu, " ").trim() ||
    (boundary.generatedImage ? "Generated image" : "Message");
  const characters = Array.from(line);
  const excerpt = characters.length > 64
    ? characters.slice(0, 64).join("").trimEnd() + "…"
    : line;
  return "Branched at " + excerpt;
}

/** Stage an independent transcript. Its fresh session ID is private until publish succeeds. */
export async function branchConversation<T>(
  storage: StorageProvider,
  records: readonly ConversationRecord[],
  messageId: string,
  sessionId: string,
  floorKey: string,
  publish: () => Promise<T>,
  prepare?: (
    boundary: ConversationRecord,
    stage: (key: string, value: string) => Promise<void>,
  ) => Promise<ClassificationLevel>,
): Promise<T> {
  const boundary = records.find((record) =>
    record.message_id === messageId &&
    (record.role === "user" ||
      (record.role === "assistant" && !record.tool_calls?.length))
  );
  if (!boundary) {
    throw new Error("This message is no longer in the active chat history.");
  }
  const prefix = records.filter((record) =>
    record.sequence <= boundary.sequence
  );
  const written: string[] = [];
  async function stage(key: string, value: string) {
    written.push(key);
    await storage.set(key, value);
  }
  try {
    let taint = await stageConversationPrefix(prefix, sessionId, stage);
    if (prepare) {
      taint = maxClassification(taint, await prepare(boundary, stage));
    }
    await stage(floorKey, taint);
    return await publish();
  } catch (error) {
    await Promise.all(written.map((key) => storage.delete(key)));
    throw error;
  }
}
