/**
 * Conversation persistence types — message records, store interface,
 * and retention configuration.
 *
 * Every conversation turn (user, assistant, tool_call, compaction_summary)
 * is persisted as a ConversationRecord. The MessageStore provides CRUD
 * operations and retention enforcement.
 *
 * @module
 */

import type { ManagedTranscriptIdentity } from "./managed_evidence.ts";
import type { ClassificationLevel } from "../types/classification.ts";
import type { ContentBlock } from "../image/content.ts";
import type { StorageCompareAndSet } from "../storage/provider.ts";

/** Role of a conversation record. */
export type ConversationRole =
  | "user"
  | "assistant"
  | "tool_call"
  | "compaction_summary";

/**
 * Fields carried by both {@link ConversationRecord} and
 * {@link ConversationAppendInput}.
 *
 * The optional trace fields exist so a full turn — reasoning, the assistant's
 * own tool calls, and each call's result — can be reconstructed from the store
 * alone. Without them a transcript is only the visible text, which is not
 * enough to export a distillation dataset row.
 */
interface ConversationFields {
  readonly responseFeedback?: import("../types/llm.ts").ResponseFeedbackRef;
  readonly generatedImage?: import("../image/generated_image.ts").GeneratedImage;
  readonly session_id: string;
  readonly role: ConversationRole;
  readonly content: string;
  readonly triggerSource?: string;
  readonly workerResultId?: string;
  readonly queuedPromptId?: string;
  readonly reviewRedirected?: true;
  /** Assistant tool-call text approved for display in the conversation. */
  readonly toolProgress?: true;
  /** Original user content when the message includes attachments. */
  readonly multimodal_content?: readonly ContentBlock[];
  /** Model binding under which this user image was attached. */
  readonly image_model_route?: string;
  /** Text projection for a conversation using a separate vision provider. */
  readonly vision_text?: string;
  readonly classification: ClassificationLevel;
  readonly lineage_id?: string;
  readonly compaction?: {
    readonly sourceMessageIds: readonly string[];
    readonly throughSequence: number;
  };
  readonly tool_name?: string;
  readonly tool_args?: Record<string, unknown>;
  readonly managedTranscriptIdentity?: ManagedTranscriptIdentity;
  readonly token_count?: number;
  /** Reasoning/thinking text the model emitted alongside this turn. */
  readonly reasoning?: string;
  /**
   * Provider-native tool calls the assistant emitted on this turn, verbatim.
   * Present only on `assistant` records that requested tools.
   */
  readonly tool_calls?: readonly unknown[];
  /** ID pairing a `tool_call` record's result back to the assistant's call. */
  readonly tool_call_id?: string;
  /** Provider that produced this turn (e.g. "anthropic"). */
  readonly provider?: string;
  /** Model that produced this turn, as reported by the provider. */
  readonly model?: string;
}

/** Immutable record of a single conversation turn. */
export interface ConversationRecord extends ConversationFields {
  readonly message_id: string;
  readonly timestamp: string;
  readonly sequence: number;
  readonly compacted: boolean;
  readonly expiresAt?: string;
}

/** Input for appending a new conversation record. */
export type ConversationAppendInput = ConversationFields;

/** Options for loading active (non-compacted, within resume window) records. */
export interface LoadActiveOptions {
  /** Maximum age in days for records to be considered active. Default: 7. */
  readonly resumeWindowDays?: number;
  /** Whether to exclude compacted records. Default: true. */
  readonly excludeCompacted?: boolean;
}

/** Configuration for message retention policies. */
export interface MessageRetentionConfig {
  /** Maximum age in days before a message record is deleted. Default: 30. */
  readonly maxAgeDays: number;
}

/** Store for persisting, querying, and managing conversation records. */
export interface MessageStore {
  /** Append a new conversation record. Assigns message_id, timestamp, and sequence. */
  append(input: ConversationAppendInput): Promise<ConversationRecord>;
  /** Persist the active user input immediately, leaving room for a checkpoint of its preceding history. */
  appendWithCheckpointSlot?(input: ConversationAppendInput, previousSequence: number): Promise<ConversationRecord | undefined>;
  /** Fill that slot only while the prompt, source records and authorization are still current. */
  commitCheckpointBefore?(
    prompt: ConversationRecord,
    sources: readonly ConversationRecord[],
    summary: string,
    throughSequence: number,
    current: () => boolean,
  ): Promise<boolean>;
  /** Append a record in the same transaction as the caller's guarded mutations. */
  appendWithMutations?(
    input: ConversationAppendInput,
    mutations: readonly StorageCompareAndSet[],
    current: () => boolean,
  ): Promise<ConversationRecord | undefined>;
  deleteSession?(sessionId: string): Promise<void>;
  savePreparedContent?(record: ConversationRecord, content: NonNullable<ConversationRecord["multimodal_content"]>): Promise<void>;
  setVisionText?(sessionId: string, sequence: number, text: string): Promise<void>;

  /** Remove the suffix of a locked session in one storage operation. Keep the sequence counter monotonic. */
  truncateAfter?(sessionId: string, sequence: number): Promise<void>;

  /** Load all records for a session (full audit trail, no filters). */
  loadSession(sessionId: string): Promise<ConversationRecord[]>;

  /**
   * Load active records for session restoration.
   * Filters by: not compacted, not expired, within resume window.
   */
  loadActiveRecord?(sessionId: string, sequence: number, messageId: string): Promise<ConversationRecord | undefined>;
  loadActive(
    sessionId: string,
    options?: LoadActiveOptions,
  ): Promise<ConversationRecord[]>;

  /** Mark records in a sequence range as compacted. */
  markCompacted(
    sessionId: string,
    fromSequence: number,
    toSequence: number,
  ): Promise<void>;

  /** Export all records for a session (alias for loadSession, compliance use). */
  export(sessionId: string): Promise<ConversationRecord[]>;

  /** Delete records older than maxAgeDays. Returns count of deleted records. */
  applyRetention(
    config: MessageRetentionConfig,
    now?: Date,
  ): Promise<import("../types/classification.ts").Result<number, string>>;
}
