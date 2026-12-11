/** @module agent/compactor/system_one_compaction */

import { formEvidenceRedactor, isFormInput } from "./form_evidence.ts";
import {
  collectToolCalls,
  compact,
  type Message,
  type ToolUse,
} from "fast-jev-compaction";
import type { HistoryEntry } from "../orchestrator/orchestrator_types.ts";
import { extractText } from "../../core/image/content.ts";
import type { AskSystemOne } from "../../core/types/system_one.ts";
import { isCompactionEvidence, localContinuationHandoff } from "./continuation_handoff.ts";
import { redactCredentialText } from "../../core/logger/redactor.ts";

function nativeCall(value: unknown): ToolUse {
  const call = value as {
    id?: string;
    function?: { name?: string; arguments?: string };
  };
  if (!call?.id || !call.function?.name) {
    throw new Error("Unrecognized tool call");
  }
  return {
    tool_use_id: call.id,
    tool: call.function.name,
    input: {
      arguments: isFormInput(call.function.name)
        ? "[form input redacted]"
        : call.function.arguments ?? "",
    },
  };
}

/** Apply paired call decisions to original records, retaining attachments and native metadata. */
export async function pruneToolHistory(
  history: readonly HistoryEntry[],
  ask: AskSystemOne,
) {
  const redact = formEvidenceRedactor(history);
  const formCalls = new Set(
    history.flatMap((entry) =>
      (entry.tool_calls ?? []).map(nativeCall)
        .filter((call) => isFormInput(call.tool)).map((call) =>
          call.tool_use_id
        )
    ),
  );
  const messages: Message[] = history.map((entry) => ({
    role: entry.role === "assistant" ? "assistant" : "user",
    text: entry.role === "tool" ? "" : redact(extractText(entry.content)),
    toolUses: (entry.tool_calls ?? []).map(nativeCall).map((call) => ({
      ...call,
      input: { arguments: redact(String(call.input.arguments)) },
    })),
    ...(entry.tool_call_id &&
      {
        toolResults: [{
          tool_use_id: entry.tool_call_id,
          text: formCalls.has(entry.tool_call_id)
            ? "[form result redacted]"
            : redact(extractText(entry.content)),
        }],
      }),
  }));
  const ids = messages.flatMap((message) =>
    message.toolUses.map((call) => call.tool_use_id)
  );
  const resultIds = messages.flatMap((message) =>
    message.toolResults?.map((result) => result.tool_use_id) ?? []
  );
  if (
    new Set(ids).size !== ids.length ||
    new Set(resultIds).size !== resultIds.length
  ) {
    throw new Error("Ambiguous tool call IDs in history");
  }
  const calls = collectToolCalls(messages, 6);
  const result = await compact(messages, { ask }, {
    preserveRecentMessages: 6,
  });
  const decisions = new Map(result.decisions.map((d) => [d.id, d.action]));
  const drop = new Map<number, Set<string>>();
  const results = new Map<number, HistoryEntry | null>();
  for (const call of calls) {
    const action = decisions.get(call.id);
    if (action === "drop_call") {
      const removed = drop.get(call.callIndex) ?? new Set<string>();
      removed.add(call.tool_use_id);
      drop.set(call.callIndex, removed);
      results.set(call.resultIndex, null);
    } else if (action === "drop_result") {
      const entry = history[call.resultIndex];
      const text = extractText(entry.content);
      if (text.length > 420) {
        results.set(call.resultIndex, {
          ...entry,
          content: text.slice(0, 300) +
            "\n[Tool result truncated during compaction]",
        });
      }
    }
  }
  return history.flatMap((entry, index) => {
    if (results.has(index)) return results.get(index) ?? [];
    const removed = drop.get(index);
    if (!removed) return entry;
    const calls = entry.tool_calls!.filter((call) =>
      !removed.has(nativeCall(call).tool_use_id)
    );
    if (calls.length) return { ...entry, tool_calls: calls };
    if (!entry.content.length) return [];
    const { tool_calls: _calls, ...text } = entry;
    return text;
  });
}

/** Durable owner checkpoints store one text record. Select verbatim passages for that format. */
export async function selectCheckpointText(
  history: readonly HistoryEntry[],
  ask: AskSystemOne,
  continuationHandoff = false,
) {
  const redact = formEvidenceRedactor(history);
  const passages = history.map((entry) => {
    const text = redact(extractText(entry.content));
    const role = continuationHandoff && isCompactionEvidence(entry) ? "tool or external evidence" : entry.role;
    return role + ": " + (continuationHandoff ? redactCredentialText(text) : text);
  });
  // Oversized projections go to the existing summarizer, which budgets its own digest.
  if (passages.length < 3 || passages.join("\n").length > 64000) return;
  const questions = Object.fromEntries(
    passages.slice(0, -1).map((_, i) => ["m" + i, {
      type: "noul" as const,
      instructions:
        `Does passage ${i} contain a constraint, decision, fact or unfinished work still needed to continue the latest request?`,
    }]),
  );
  const { answers } = await ask({ passages }, questions);
  const selected = [...history.keys()].filter((i) => {
    if (i === passages.length - 1) return true;
    const answer = answers["m" + i];
    if (!answer || !("noul" in answer)) {
      throw new Error("Missing passage judgment");
    }
    return answer.noul >= 0.5;
  });
  const text = continuationHandoff
    ? localContinuationHandoff(history, selected.map((i) => history[i]))
    : "[Conversation excerpts — continue from here]\n" +
      selected.map((i) => passages[i]).join("\n\n");
  return selected.length < passages.length && text.length <= 8000
    ? text
    : undefined;
}
