/**
 * Create a durable summary from the owner conversation's safe text projection.
 * @module
 */

import { createCompactor } from "../agent/compactor/compactor.ts";
import {
  compactionPolicy,
  compactSessionHistory,
} from "../agent/compactor/history_compaction.ts";
import type { HistoryEntry } from "../agent/orchestrator/orchestrator_types.ts";
import type { ToolDefinition } from "../core/types/tool.ts";
import type { SessionState } from "../core/types/session.ts";
import type { ConversationRecord } from "../core/conversation/mod.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import type { ChatSessionConfig } from "./chat_types.ts";
import { isCodingPath } from "../core/coding_config.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";

export const compactOwnerContext: ToolDefinition = {
  name: "compact_owner_context",
  description:
    "Summarize committed previous owner conversation when its length interferes with the current turn. Current work and tool exchanges remain available.",
  parameters: {},
};

export const ownerCompactionRequested = "Owner context compaction requested.";

/** Records chosen for one checkpoint: the previous summary plus the next safe text messages. */
interface CompactionSelection {
  /** Every text message after the previous checkpoint and before the active turn. */
  readonly candidates: readonly ConversationRecord[];
  /** The candidates that this checkpoint summarizes. */
  readonly messages: readonly ConversationRecord[];
  /** The previous summary, if any, followed by `messages`. */
  readonly source: readonly ConversationRecord[];
}

function historyRole(role: ConversationRecord["role"]): HistoryEntry["role"] {
  return role === "assistant" ? "assistant" : "user";
}

function isCompactableText(record: ConversationRecord): boolean {
  return record.role === "user" ||
    (record.role === "assistant" && !record.reviewRedirected &&
      !record.tool_calls?.length);
}

function hasMedia(record: ConversationRecord): boolean {
  return !!(record.multimodal_content?.some((block) => block.type !== "text") ||
    record.generatedImage);
}

/** Pick the records after the previous checkpoint that may be summarized. */
function selectCompactionRecords(
  records: readonly ConversationRecord[],
  duringTurn: boolean | undefined,
): CompactionSelection {
  const last = records.findLast((record) =>
    record.role === "compaction_summary" && record.compaction
  );
  const through = last?.compaction?.throughSequence ?? -1;
  const activeSequence = duringTurn
    ? records.findLast(({ role }) => role === "user")?.sequence ?? -1
    : Infinity;
  const candidates = records.filter((record) =>
    record.sequence > through && record.sequence < activeSequence &&
    isCompactableText(record)
  );
  // A through-sequence checkpoint must never hide an attachment or generated image.
  const firstMedia = records.find((record) =>
    record.sequence > through && hasMedia(record)
  );
  const messages = candidates.filter((record) =>
    !firstMedia || record.sequence < firstMedia.sequence
  ).slice(0, 128);
  return { candidates, messages, source: last ? [last, ...messages] : messages };
}

/** Build the in-memory history that replaces the summarized records. */
function buildReplacementHistory(
  summary: string,
  remaining: readonly ConversationRecord[],
  taint: ClassificationLevel,
): HistoryEntry[] {
  return [
    {
      role: "user",
      content: `[CONTEXT SUMMARY]\n${summary}`,
    },
    ...remaining
      .filter(({ classification }) => canFlowTo(classification, taint))
      .map((
        { role, content, multimodal_content, image_model_route },
      ): HistoryEntry => ({
        role: historyRole(role),
        content: multimodal_content ?? content,
        ...(image_model_route && { imageModelRoute: image_model_route }),
      })),
  ];
}

export async function checkpointOwnerCompaction(
  config: Pick<ChatSessionConfig, "providerRegistry" | "hookRunner">,
  session: SessionState,
  taint: ClassificationLevel,
  store: NonNullable<ChatSessionConfig["messageStore"]>,
  options?: {
    readonly signal?: AbortSignal;
    readonly duringTurn?: boolean;
    readonly beforeCommit?: () => Promise<void>;
    readonly getTaint?: () => ClassificationLevel;
    readonly current?: () => boolean;
    readonly continuationHandoff?: boolean;
  },
) {
  const signal = options?.signal ?? new AbortController().signal;
  const records = (await store.loadActive(session.id))
    .sort((left, right) => left.sequence - right.sequence);
  const { candidates, messages, source } = selectCompactionRecords(
    records,
    options?.duringTurn,
  );
  const empty = {
    messagesBefore: source.length,
    messagesAfter: source.length,
    tokensBefore: 0,
    tokensAfter: 0,
  };
  if (
    source.length < 3 ||
    source.some((record) => !canFlowTo(record.classification, taint))
  ) {
    return { result: empty, saved: false };
  }
  const latestSource = messages.at(-1);
  const admitted = await config.hookRunner.evaluateHook(
    "PRE_CONTEXT_INJECTION",
    {
      session,
      input: { source_type: "OWNER", operation: "compact_owner_history" },
    },
  );
  if (!admitted.allowed || !latestSource || signal?.aborted) {
    return { result: empty, saved: false };
  }
  const coveredThrough = source[0]?.compaction?.throughSequence ?? -1;
  const evidence = options?.continuationHandoff ? records.filter((record) =>
    record.role === "tool_call" && record.sequence > coveredThrough &&
    record.sequence <= latestSource.sequence && canFlowTo(record.classification, taint) &&
    ["read_file", "write_file", "edit_file", "run_command"].includes(record.tool_name ?? "")
  ).slice(-12) : [];
  const previous = source[0]?.role === "compaction_summary" ? source[0] : undefined;
  const checkpointSource = evidence.length ? [
    ...(previous ? [previous] : []),
    ...[...(previous ? source.slice(1) : source), ...evidence].sort((left, right) => left.sequence - right.sequence),
  ] : source;
  const projection: HistoryEntry[] = checkpointSource.map((record) => {
    if (record.role !== "tool_call") {
      return {
        role: historyRole(record.role),
        content: record.content,
        ...((record.triggerSource || record.workerResultId) && { compactionEvidence: true as const }),
      };
    }
    const path = record.tool_args?.path;
    const command = record.tool_args?.command;
    const target = typeof path === "string" && path.startsWith("repo/") && isCodingPath(path.slice(5))
      ? redactCredentialText(path)
      : record.tool_name === "run_command" && typeof command === "string" && command.length <= 400
      ? redactCredentialText(command)
      : "";
    const detail = record.tool_name === "read_file" ? "" : redactCredentialText(record.content).slice(0, 480);
    return {
      role: "assistant",
      compactionEvidence: true,
      content: `Observed ${record.tool_name} result${target ? " for " + target : ""}${detail ? "\n" + detail : ""}`,
    };
  });
  const histories = new Map([[session.id as string, projection]]);
  const result = await compactSessionHistory(
    session.id,
    histories,
    config.providerRegistry,
    createCompactor({ continuationHandoff: options?.continuationHandoff }),
    taint,
    signal,
    compactionPolicy(
      {
        ...config,
        getSessionTaint: options?.getTaint ?? (() => taint),
      },
      { ...session, taint },
      signal,
      options?.current ?? (() => true),
    ),
  );
  const summary = projection[0]?.content;
  if (
    result.messagesAfter !== 1 || typeof summary !== "string" ||
    summary.length > 8000 || summary.trim().length === 0 ||
    signal?.aborted
  ) {
    return { result: empty, saved: false };
  }
  await options?.beforeCommit?.();
  const committed = await store.append({
    session_id: session.id,
    role: "compaction_summary",
    classification: taint,
    content: summary,
    compaction: {
      sourceMessageIds: checkpointSource.map((record) => record.message_id),
      throughSequence: latestSource.sequence,
    },
  });
  const replacement = buildReplacementHistory(
    summary,
    candidates.slice(messages.length),
    taint,
  );
  return { result, saved: true, replacement, committed };
}
