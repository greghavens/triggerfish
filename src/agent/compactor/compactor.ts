/**
 * Conversation compactor — manages context window usage.
 *
 * Provides automatic budget-aware compaction and LLM-based summarization.
 *
 * Compaction strategy: the entire conversation history is summarized
 * into ONE message — a comprehensive briefing the LLM reads after its
 * system prompt to pick up exactly where it left off. No arbitrary
 * "keep last N turns" — the summary IS the context.
 *
 * - Auto-compact (fires at 70% budget): keyword-based placeholder summary,
 *   or for Code a local continuation handoff that `autoCompactHistory`
 *   replaces with the authorized model handoff when a route is eligible
 * - /compact (explicit): LLM generates a real summary of the full history
 *
 * Both produce a single summary message. The system prompt (SPINE.md,
 * tools, platform sections) is handled by the orchestrator and is
 * always present — the compactor only manages conversation history.
 *
 * Token counting utilities are in compactor_tokens.ts.
 * Keyword extraction is in compactor_keywords.ts.
 *
 * @module
 */

import type { HistoryEntry } from "../orchestrator/orchestrator_types.ts";
import type { LlmMessage, LlmProvider } from "../llm.ts";
import { extractText } from "../../core/image/content.ts";
import { modelChatContent } from "../../core/image/chat_file_text.ts";
import { countTokens, estimateHistoryTokens } from "./compactor_tokens.ts";
import { extractKeywords } from "./compactor_keywords.ts";
import { continuationSummaryPrompt, handoffHeadings, isCompactionEvidence, isContinuationCheckpoint, isHandoffUserInput, isStructuredHandoff, localContinuationHandoff, normalizeHandoffHeadings } from "./continuation_handoff.ts";
import { formEvidenceRedactor } from "./form_evidence.ts";
import { redactCredentialText } from "../../core/logger/redactor.ts";

// Re-export token utilities for backward compatibility
export {
  countContentTokens,
  countTokens,
  estimateHistoryTokens,
  estimateTokens,
} from "./compactor_tokens.ts";

/** Configuration for the conversation compactor. */
export interface CompactorConfig {
  /** Maximum token budget (model context window). Default: 100000 */
  readonly contextBudget: number;
  readonly continuationHandoff?: boolean;
}

export type { CompactResult } from "../../core/types/orchestrator.ts";

/** The compactor interface for managing conversation history size. */
export interface Compactor {
  readonly continuationHandoff?: boolean;
  /**
   * Auto-compact history if total context usage exceeds threshold.
   *
   * @param history - Conversation history entries
   * @param overheadTokens - Tokens already consumed by system prompt, tool
   *   definitions, and other fixed context outside the history. The compactor
   *   adds this to the history token count before comparing against the budget,
   *   ensuring compaction fires based on *total* context usage rather than
   *   history tokens alone. Defaults to 0 (backward-compatible).
   */
  compact(
    history: readonly HistoryEntry[],
    overheadTokens?: number,
  ): readonly HistoryEntry[];
  /** Force LLM-based summarization. Returns new history (single summary message). */
  summarize(
    history: readonly HistoryEntry[],
    provider: LlmProvider,
    signal?: AbortSignal,
    handoffFallback?: readonly HistoryEntry[],
  ): Promise<readonly HistoryEntry[]>;
  /** Get token count for a history. */
  getTokenEstimate(history: readonly HistoryEntry[]): number;
  /** Update the context budget (e.g. when switching models). */
  updateBudget(budget: number): void;
}

/** Extract tool-call function names from a native tool_calls array. */
function extractToolCallNames(toolCalls: readonly unknown[]): string[] {
  return toolCalls
    .map((tc) => {
      const fn = (tc as { function?: { name?: string } }).function;
      return typeof fn?.name === "string" ? fn.name : null;
    })
    .filter((n): n is string => n !== null);
}

/** Render a history entry as a digest line, including any tool call metadata. */
function formatEntryForDigest(entry: HistoryEntry, distinguishEvidence = false): string {
  const text = extractText(modelChatContent(entry.content));
  const truncated = text.length > 2000
    ? text.slice(0, 2000) + "… [truncated]"
    : text;

  if (entry.tool_calls && entry.tool_calls.length > 0) {
    const names = extractToolCallNames(entry.tool_calls);
    const tools = names.length > 0 ? names.join(", ") : "unknown";
    const body = truncated.length > 0 ? truncated : "(tool-call-only)";
    return `${entry.role} [called tools: ${tools}]: ${body}`;
  }
  if (entry.tool_call_id) {
    return `tool [result for ${entry.tool_call_id}]: ${truncated}`;
  }
  return `${distinguishEvidence && isCompactionEvidence(entry) ? "tool or external evidence" : entry.role}: ${truncated}`;
}

/**
 * Build a brief digest of the conversation for the LLM summarizer prompt.
 * Truncates individual messages to keep the prompt manageable, and
 * surfaces tool-call metadata so the summary preserves what work the
 * agent actually performed.
 */
function buildDigest(
  history: readonly HistoryEntry[],
  maxTokens: number,
  recentFirst = false,
): string {
  if (recentFirst) {
    const checkpoint = history.find(isContinuationCheckpoint);
    const newestCost = countTokens(formatEntryForDigest(history[history.length - 1], true));
    const first = checkpoint
      ? previousHandoffDigest(checkpoint, maxTokens - Math.min(newestCost, Math.floor(maxTokens / 4)))
      : formatEntryForDigest(history[0], true).slice(0, Math.max(120, maxTokens));
    const lead = first && countTokens(first) <= maxTokens ? [first] : [];
    const tail: string[] = [];
    let remaining = maxTokens - (lead.length ? countTokens(first) : 0);
    for (let i = history.length - 1; i > 0; i--) {
      if (history[i] === checkpoint) continue;
      const line = formatEntryForDigest(history[i], true);
      const cost = countTokens(line);
      if (cost > remaining) continue;
      tail.push(line);
      remaining -= cost;
    }
    return [...lead, ...tail.reverse()].join("\n\n");
  }
  const parts: string[] = [];
  let tokens = 0;

  for (const entry of history) {
    const line = formatEntryForDigest(entry);
    const lineTokens = countTokens(line);
    if (tokens + lineTokens > maxTokens) break;
    tokens += lineTokens;
    parts.push(line);
  }

  return parts.join("\n\n");
}

function previousHandoffDigest(entry: HistoryEntry, budget: number) {
  const previous = extractText(modelChatContent(entry.content));
  if (countTokens(previous) <= budget) return previous;
  // Keep every section represented when the current model has less room
  // than the model that wrote the saved checkpoint.
  const lines = normalizeHandoffHeadings(previous).split("\n");
  const sectionBudget = Math.max(0, Math.floor((budget - countTokens(handoffHeadings.join("\n"))) / handoffHeadings.length));
  if (!sectionBudget) return "";
  const sections = handoffHeadings.map((heading, i) => {
    const start = lines.indexOf(heading) + 1;
    if (!start) return heading;
    const next = handoffHeadings[i + 1];
    const end = next ? lines.indexOf(next, start) : -1;
    const text = lines.slice(start, end < 0 ? undefined : end).join("\n");
    let body = text.slice(0, sectionBudget * 4);
    while (body && countTokens(body) > sectionBudget) body = body.slice(0, Math.floor(body.length * 0.75));
    return heading + "\n" + body;
  });
  return sections.join("\n");
}

/** Find the last message text from a specific role, truncated to 500 chars. */
function findLastEntryContent(
  history: readonly HistoryEntry[],
  role: string,
  skipBracketed: boolean,
): string {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== role) continue;
    const text = extractText(history[i].content);
    if (skipBracketed && text.startsWith("[")) continue;
    return text.length > 500 ? text.slice(0, 500) + "…" : text;
  }
  return "";
}

/** Collect distinct tool names that were called across the history. */
function collectToolNamesUsed(history: readonly HistoryEntry[]): string[] {
  const seen = new Set<string>();
  for (const entry of history) {
    if (!entry.tool_calls) continue;
    for (const name of extractToolCallNames(entry.tool_calls)) {
      seen.add(name);
    }
  }
  return [...seen];
}

/** Build a keyword-based auto-compact summary entry from conversation history. */
function buildCompactSummaryEntry(
  history: readonly HistoryEntry[],
): HistoryEntry {
  const keywords = extractKeywords(history);
  const topicStr = keywords.length > 0
    ? ` Topics discussed: ${keywords.join(", ")}.`
    : "";
  const toolNames = collectToolNamesUsed(history);
  const toolsStr = toolNames.length > 0
    ? ` Tools called: ${toolNames.join(", ")}.`
    : "";
  const lastUserContent = findLastEntryContent(history, "user", true);
  const lastAssistantContent = findLastEntryContent(
    history,
    "assistant",
    false,
  );
  const parts = [
    `[Conversation context: ${history.length} messages were exchanged.${topicStr}${toolsStr}`,
  ];
  if (lastUserContent) parts.push(`The user last said: "${lastUserContent}"`);
  if (lastAssistantContent) {
    parts.push(`You last responded: "${lastAssistantContent}"`);
  }
  parts.push("Continue the conversation from here.]");
  return { role: "user", content: parts.join(" ") };
}

/** Build the prompt messages for LLM-based conversation summarization. */
function buildSummarizerMessages(digest: string): LlmMessage[] {
  return [
    {
      role: "system",
      content:
        "You are a conversation summarizer. Your job is to write a concise " +
        "briefing that lets an AI assistant continue this conversation " +
        "seamlessly.\n\n" +
        "Include:\n" +
        "- Key facts, decisions, and agreements made\n" +
        "- What the user is currently working on or asking about\n" +
        "- Any pending tasks, unanswered questions, or next steps\n" +
        "- Important context the assistant needs to give a good next " +
        "response\n\n" +
        'Write in second person ("The user asked you to...", ' +
        '"You suggested...").\n' +
        "Be concise but complete — this summary replaces the entire " +
        "conversation history.\n" +
        "Maximum 300 words.",
    },
    { role: "user", content: digest },
  ];
}

/**
 * Create a conversation compactor.
 *
 * @param config - Optional partial configuration (defaults applied)
 * @returns A Compactor instance
 */
export function createCompactor(
  config?: Partial<CompactorConfig>,
): Compactor {
  let contextBudget = config?.contextBudget ?? 100_000;
  const continuationHandoff = config?.continuationHandoff === true;
  /** Auto-compact triggers at 70% of context budget. */
  let autoTriggerThreshold = Math.floor(contextBudget * 0.7);

  function compact(
    history: readonly HistoryEntry[],
    overheadTokens = 0,
  ): readonly HistoryEntry[] {
    if (history.length === 0) return history;
    const totalTokens = estimateHistoryTokens(history) + overheadTokens;
    if (totalTokens <= autoTriggerThreshold) return history;
    if (history.length <= 2) return history;
    if (!continuationHandoff) return [buildCompactSummaryEntry(history)];
    const latest = history.findLastIndex(isHandoffUserInput);
    const tail = latest > 0 ? history.slice(latest) : [];
    // Keep a complete recent exchange when it fits. Never cut a tool pair
    // out of the middle or discard the active user input.
    const keep = tail.length > 0 && estimateHistoryTokens(tail) < contextBudget / 2
      ? tail
      : latest > 0 ? [history[latest]] : [];
    const source = keep.length && keep === tail
      ? history.slice(0, latest)
      : history.filter((entry) => entry !== keep[0]);
    const summarized: HistoryEntry[] = [{ role: "user", content: localContinuationHandoff(source) }, ...keep];
    return estimateHistoryTokens(summarized) < estimateHistoryTokens(history) ? summarized : history;
  }

  async function summarize(
    history: readonly HistoryEntry[],
    provider: LlmProvider,
    signal?: AbortSignal,
    handoffFallback?: readonly HistoryEntry[],
  ): Promise<readonly HistoryEntry[]> {
    if (history.length <= 2) return history;
    const digest = buildDigest(history, Math.floor(contextBudget * 0.25), continuationHandoff);
    if (continuationHandoff) {
      const redactor = formEvidenceRedactor(history);
      const messages: LlmMessage[] = [
        { role: "system", content: continuationSummaryPrompt(history) },
        { role: "user", content: redactCredentialText(redactor(digest)) },
      ];
      for (let attempt = 0; attempt < 2; attempt++) {
        signal?.throwIfAborted();
        const result = await provider.complete(messages, [], signal ? { signal } : {});
        signal?.throwIfAborted();
        if (!result.toolCalls?.length && result.finishReason !== "length" &&
          result.finishReason !== "content_filter" &&
          isStructuredHandoff(result.content)) {
          const summary: HistoryEntry[] = [
            { role: "user", content: "[Conversation handoff]\n" + normalizeHandoffHeadings(redactCredentialText(redactor(result.content))) },
          ];
          if (String(summary[0].content).length <= 8000 &&
            estimateHistoryTokens(summary) < estimateHistoryTokens(history)) return summary;
        }
        messages.push({
          role: "user",
          content: "Use the exact required headings above. Return a concise handoff without calling tools.",
        });
      }
      const fallback = handoffFallback ?? [{ role: "user" as const, content: localContinuationHandoff(history) }];
      return estimateHistoryTokens(fallback) < estimateHistoryTokens(history) ? fallback : history;
    }
    const result = await provider.complete(
      buildSummarizerMessages(digest),
      [],
      signal ? { signal } : {},
    );
    return [{
      role: "user",
      content: `[Conversation summary — continue from here]: ${result.content}`,
    }];
  }

  function getTokenEstimate(
    history: readonly HistoryEntry[],
  ): number {
    return estimateHistoryTokens(history);
  }

  function updateBudget(budget: number): void {
    contextBudget = budget;
    autoTriggerThreshold = Math.floor(contextBudget * 0.7);
  }

  return { compact, summarize, getTokenEstimate, updateBudget, continuationHandoff };
}
