/**
 * Conversation store — persists and queries conversation records
 * backed by a {@link StorageProvider}.
 *
 * Records are stored under `conv:{session_id}:{sequence_padded_12}`.
 * Session sequence counters are stored under `conv-session:{session_id}`.
 *
 * @module
 */

import { validManagedTranscriptIdentity } from "./managed_evidence.ts";
import type { Result } from "../types/classification.ts";
import type { StorageProvider } from "../storage/provider.ts";
import { createLogger } from "../logger/mod.ts";

const log = createLogger("conversation-store");
import type {
  ConversationAppendInput,
  ConversationRecord,
  LoadActiveOptions,
  MessageRetentionConfig,
  MessageStore,
} from "./conversation_types.ts";
import {
  convRecordKey,
  convSessionIndexKey,
  deserialiseConvRecord,
  serialiseConvRecord,
  truncateToolArgs,
} from "./conversation_serde.ts";

/** Default resume window in days. */
const DEFAULT_RESUME_WINDOW_DAYS = 7;

/** Read and increment the sequence counter for a session. */
async function nextSequence(
  storage: StorageProvider,
  sessionId: string,
): Promise<number> {
  const indexKey = convSessionIndexKey(sessionId);
  const raw = await storage.get(indexKey);
  const current = raw !== null
    ? (JSON.parse(raw) as { lastSequence: number }).lastSequence
    : -1;
  const next = current + 1;
  await storage.set(indexKey, JSON.stringify({ lastSequence: next }));
  return next;
}

/** Build a ConversationRecord from append input. */
function buildRecord(
  input: ConversationAppendInput,
  sequence: number,
): ConversationRecord {
  return {
    message_id: crypto.randomUUID(),
    session_id: input.session_id,
    role: input.role,
    ...(input.role === "assistant" && input.generatedImage && { generatedImage: input.generatedImage }),
    content: input.content,
    ...(input.queuedPromptId && { queuedPromptId: input.queuedPromptId }),
    ...(input.workerResultId && { workerResultId: input.workerResultId }),
    ...(input.role === "assistant" && input.reviewRedirected && { reviewRedirected: true }),
    ...(input.role === "assistant" && input.toolProgress && { toolProgress: true }),
    ...(input.role === "user" && input.triggerSource && { triggerSource: input.triggerSource }),
    ...(input.role === "user" && input.multimodal_content && {
      multimodal_content: input.multimodal_content,
      image_model_route: input.image_model_route,
      vision_text: input.vision_text,
    }),
    classification: input.classification,
    timestamp: new Date().toISOString(),
    sequence,
    compacted: false,
    ...(input.role === "compaction_summary" && input.compaction && {
      compaction: input.compaction,
    }),
    ...(input.lineage_id !== undefined ? { lineage_id: input.lineage_id } : {}),
    ...(input.tool_name !== undefined ? { tool_name: input.tool_name } : {}),
    ...(input.tool_args !== undefined
      ? { tool_args: truncateToolArgs(input.tool_args) }
      : {}),
    ...(input.role === "tool_call" && input.tool_args &&
      Object.keys(input.tool_args).length === 0 &&
      validManagedTranscriptIdentity(input.managedTranscriptIdentity) &&
      (input.tool_name === "todo_read" ||
        (input.tool_name === "read_committed_observation" &&
          input.managedTranscriptIdentity.observationGrantDigest)) &&
      {
        managedTranscriptIdentity: {
          source: input.managedTranscriptIdentity.source,
          channelId: input.managedTranscriptIdentity.channelId,
          createdAt: input.managedTranscriptIdentity.createdAt,
          isTrigger: input.managedTranscriptIdentity.isTrigger,
          ceiling: input.managedTranscriptIdentity.ceiling,
          ...(input.tool_name === "read_committed_observation" && {
            observationGrantDigest:
              input.managedTranscriptIdentity.observationGrantDigest,
          }),
        },
      }),
    ...(input.token_count !== undefined
      ? { token_count: input.token_count }
      : {}),
    ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
    ...(input.tool_calls !== undefined ? { tool_calls: input.tool_calls } : {}),
    ...(input.tool_call_id !== undefined
      ? { tool_call_id: input.tool_call_id }
      : {}),
    ...(input.role === "assistant" && input.responseFeedback && { responseFeedback: input.responseFeedback }),
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
  };
}

/** Load all conversation records for a session from storage. */
async function loadAllRecords(
  storage: StorageProvider,
  sessionId: string,
): Promise<ConversationRecord[]> {
  const prefix = `conv:${sessionId}:`;
  const keys = await storage.list(prefix);
  const records: ConversationRecord[] = [];
  for (const key of keys) {
    const raw = await storage.get(key);
    if (raw !== null) {
      records.push(deserialiseConvRecord(raw));
    }
  }
  return records;
}

/** Check if a record is within the resume window. */
function isWithinResumeWindow(
  record: ConversationRecord,
  now: Date,
  windowDays: number,
): boolean {
  const recordTime = new Date(record.timestamp).getTime();
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  return now.getTime() - recordTime <= windowMs;
}

/** Check if a record has expired. */
function isExpired(record: ConversationRecord, now: Date): boolean {
  if (record.expiresAt === undefined) return false;
  return new Date(record.expiresAt).getTime() <= now.getTime();
}

/**
 * Create a new {@link MessageStore} backed by the given {@link StorageProvider}.
 *
 * All records are persisted under the `conv:` key namespace. Session sequence
 * counters are stored under `conv-session:`.
 */
export function createMessageStore(storage: StorageProvider): MessageStore {
  return {
    async append(input: ConversationAppendInput): Promise<ConversationRecord> {
      const sequence = await nextSequence(storage, input.session_id);
      const record = buildRecord(input, sequence);
      await storage.set(
        convRecordKey(input.session_id, sequence),
        serialiseConvRecord(record),
      );
      return record;
    },

    async appendWithCheckpointSlot(input, previousSequence) {
      if (input.role !== "user" || !storage.compareAndSetBatch) return;
      const indexKey = convSessionIndexKey(input.session_id);
      const index = await storage.get(indexKey);
      if (!index || JSON.parse(index).lastSequence !== previousSequence) return;
      const sequence = previousSequence + 2;
      const prompt = buildRecord(input, sequence);
      const key = convRecordKey(input.session_id, sequence);
      const encoded = serialiseConvRecord(prompt);
      const saved = await storage.compareAndSetBatch([
        { key: indexKey, expected: index, value: JSON.stringify({ lastSequence: sequence }) },
        { key, expected: null, value: encoded },
      ]).catch(async error => {
        if (await storage.get(key).catch(() => null) === encoded) return true;
        throw error;
      });
      return saved ? prompt : undefined;
    },

    async commitCheckpointBefore(prompt, sources, summary, throughSequence, current) {
      if (!storage.compareAndSetBatch || !sources.length || !current()) return false;
      const sequence = prompt.sequence - 1;
      if (throughSequence >= sequence || sources.some(row =>
        row.session_id !== prompt.session_id || row.sequence >= sequence
      )) return false;
      const checkpoint = buildRecord({
        session_id: prompt.session_id, role: "compaction_summary", classification: prompt.classification,
        content: summary, compaction: { sourceMessageIds: sources.map(row => row.message_id), throughSequence },
      }, sequence);
      const index = JSON.stringify({ lastSequence: prompt.sequence });
      return await storage.compareAndSetBatch([
        { key: convSessionIndexKey(prompt.session_id), expected: index, value: index },
        ...[...sources, prompt].map(row => {
          const raw = serialiseConvRecord(row);
          return { key: convRecordKey(row.session_id, row.sequence), expected: raw, value: raw };
        }),
        { key: convRecordKey(prompt.session_id, sequence), expected: null, value: serialiseConvRecord(checkpoint) },
      ]);
    },

    async appendWithMutations(input, mutations, current) {
      if (!storage.compareAndSetBatch) return;
      const indexKey = convSessionIndexKey(input.session_id);
      const index = await storage.get(indexKey);
      const sequence = index === null
        ? 0
        : (JSON.parse(index) as { lastSequence: number }).lastSequence + 1;
      const key = convRecordKey(input.session_id, sequence);
      const record = buildRecord(input, sequence);
      const encoded = serialiseConvRecord(record);
      if (!current()) return;
      const committed = await storage.compareAndSetBatch([
        ...mutations,
        { key: indexKey, expected: index, value: JSON.stringify({ lastSequence: sequence }) },
        { key, expected: null, value: encoded },
      ]).catch(async (error) => {
        // The unique prepared record proves the whole transaction committed.
        // Without that proof the outcome is unknown: report the write error,
        // and callers reconcile from stored state.
        if (await storage.get(key).catch(() => null) === encoded) return true;
        throw error;
      });
      return committed ? record : undefined;
    },

    async deleteSession(sessionId) {
      const prefix = "conv:" + sessionId + ":";
      if (storage.deleteRange) await storage.deleteRange(prefix, prefix + "\u{10ffff}");
      else for (const key of await storage.list(prefix)) await storage.delete(key);
      await storage.delete(convSessionIndexKey(sessionId));
    },

    async savePreparedContent(record, content) {
      if (!storage.compareAndSet) return;
      const key = convRecordKey(record.session_id, record.sequence);
      const raw = await storage.get(key);
      if (raw === null) return;
      const existing = deserialiseConvRecord(raw);
      if (existing.message_id === record.message_id && existing.role === "user") {
        await storage.compareAndSet(key, raw, serialiseConvRecord({ ...existing, multimodal_content: content }));
      }
    },

    async truncateAfter(sessionId, sequence) {
      if (!storage.deleteRange) throw new Error("This store cannot edit chat history.");
      if (!Number.isSafeInteger(sequence) || sequence < -1) throw new Error("Invalid chat history boundary.");
      await storage.deleteRange(convRecordKey(sessionId, sequence + 1), `conv:${sessionId}:\u{10ffff}`);
    },

    async setVisionText(sessionId, sequence, text): Promise<void> {
      const key = convRecordKey(sessionId, sequence);
      for (let attempt = 0; attempt < 3; attempt++) {
        const raw = await storage.get(key);
        if (raw === null) return;
        const record = deserialiseConvRecord(raw);
        if (record.role !== "user" || record.session_id !== sessionId || !record.multimodal_content) return;
        const updated = serialiseConvRecord({ ...record, vision_text: text });
        if (!storage.compareAndSet) {
          await storage.set(key, updated);
          return;
        }
        if (await storage.compareAndSet(key, raw, updated)) return;
      }
      log.warn("Image description could not be saved after concurrent updates", {
        operation: "setVisionText",
        sessionId,
        sequence,
      });
    },

    loadSession(sessionId: string): Promise<ConversationRecord[]> {
      return loadAllRecords(storage, sessionId);
    },

    async loadActiveRecord(sessionId, sequence, messageId) {
      if (!Number.isSafeInteger(sequence) || sequence < 0) return;
      const raw = await storage.get(convRecordKey(sessionId, sequence));
      if (raw === null) return;
      const row = deserialiseConvRecord(raw);
      const now = new Date();
      if (row.session_id === sessionId && row.message_id === messageId && !row.compacted &&
          !isExpired(row, now) && isWithinResumeWindow(row, now, DEFAULT_RESUME_WINDOW_DAYS)) return row;
    },

    async loadActive(
      sessionId: string,
      options?: LoadActiveOptions,
    ): Promise<ConversationRecord[]> {
      const windowDays = options?.resumeWindowDays ??
        DEFAULT_RESUME_WINDOW_DAYS;
      const excludeCompacted = options?.excludeCompacted ?? true;
      const now = new Date();
      const all = await loadAllRecords(storage, sessionId);
      return all.filter((r) => {
        if (excludeCompacted && r.compacted) return false;
        if (isExpired(r, now)) return false;
        if (!isWithinResumeWindow(r, now, windowDays)) return false;
        return true;
      });
    },

    async markCompacted(
      sessionId: string,
      fromSequence: number,
      toSequence: number,
    ): Promise<void> {
      for (let seq = fromSequence; seq <= toSequence; seq++) {
        const key = convRecordKey(sessionId, seq);
        const raw = await storage.get(key);
        if (raw === null) continue;
        const record = deserialiseConvRecord(raw);
        const updated: ConversationRecord = { ...record, compacted: true };
        await storage.set(key, serialiseConvRecord(updated));
      }
    },

    export(sessionId: string): Promise<ConversationRecord[]> {
      return loadAllRecords(storage, sessionId);
    },

    async applyRetention(
      config: MessageRetentionConfig,
      now?: Date,
    ): Promise<Result<number, string>> {
      const referenceTime = now ?? new Date();
      const maxAgeMs = config.maxAgeDays * 24 * 60 * 60 * 1000;

      try {
        const keys = await storage.list("conv:");
        // Exclude conv-session: index keys
        const recordKeys = keys.filter((k) => !k.startsWith("conv-session:"));
        let deletedCount = 0;

        for (const key of recordKeys) {
          const raw = await storage.get(key);
          if (raw === null) continue;
          try {
            const record = deserialiseConvRecord(raw);
            const ageMs = referenceTime.getTime() -
              new Date(record.timestamp).getTime();
            if (ageMs > maxAgeMs) {
              await storage.delete(key);
              deletedCount++;
            }
          } catch (err: unknown) {
            log.warn(
              "Conversation record deserialization failed during retention",
              { operation: "applyRetention", key, err },
            );
            continue;
          }
        }

        return { ok: true, value: deletedCount };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: `Message retention policy failed: ${message}`,
        };
      }
    },
  };
}
