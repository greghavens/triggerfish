import type { ConversationRecord } from "./conversation_types.ts";

import { canFlowTo, type ClassificationLevel } from "../types/classification.ts";

/** Check each checkpoint against earlier readable rows, including earlier checkpoints it cites. */
export function authorizedCompactionRecords(records: readonly ConversationRecord[], level: ClassificationLevel) {
  const available = new Set<string>();
  const checkpoints: ConversationRecord[] = [];
  for (const row of records) {
    if (!canFlowTo(row.classification, level)) continue;
    if (row.role === "compaction_summary") {
      const ids = row.compaction?.sourceMessageIds;
      if (!ids?.length || !ids.every(id => available.has(id)) || !row.content.trim()) continue;
      checkpoints.push(row);
    }
    available.add(row.message_id);
  }
  return checkpoints;
}

export function visibleChatHistoryMessage(record: ConversationRecord): boolean {
  return record.role === "user" ||
    (record.role === "assistant" && (!record.tool_calls?.length ||
      (record.toolProgress === true && !!record.content.trim())));
}

/** Locate a saved prompt, allowing only hidden tool records up to the observed transcript head. */
export function savedUserPromptIndex(
  records: readonly ConversationRecord[],
  messageId: string,
  headId = messageId,
): number {
  if (records.at(-1)?.message_id !== headId) return -1;
  const index = records.findLastIndex((row) =>
    row.role === "compaction_summary" || visibleChatHistoryMessage(row)
  );
  const prompt = records[index];
  return prompt?.role === "user" && prompt.message_id === messageId ? index : -1;
}
