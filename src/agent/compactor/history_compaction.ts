/**
 * Session history compaction strategies.
 *
 * Provides sliding-window (keyword-based placeholder) and
 * LLM-based summarization compaction for conversation history.
 *
 * @module
 */

import {
  pruneToolHistory,
  selectCheckpointText,
} from "./system_one_compaction.ts";
import { authorizedSystemOne } from "../dispatch/system_one.ts";
import type { OrchestratorConfig } from "../orchestrator/orchestrator_types.ts";
import type { LlmMessage } from "../../core/types/llm.ts";
import type { SessionState } from "../../core/types/session.ts";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import type { SessionId } from "../../core/types/session.ts";
import type { LlmProvider, LlmProviderRegistry } from "../llm.ts";
import type { Compactor, CompactResult } from "./compactor.ts";
import { createCompactor, estimateHistoryTokens } from "./compactor.ts";
import type { HistoryEntry } from "../orchestrator/orchestrator_types.ts";
import { createLogger } from "../../core/logger/mod.ts";
import {
  isContinuationCheckpoint,
  localContinuationHandoff,
} from "./continuation_handoff.ts";

const log = createLogger("agent.compactor.history-compaction");

export function compactionPolicy(
  config: Pick<
    OrchestratorConfig,
    "providerRegistry" | "hookRunner" | "getSessionTaint"
  >,
  session: SessionState,
  signal: AbortSignal,
  current: () => boolean,
) {
  const available = () =>
    !signal.aborted && current() &&
    (config.getSessionTaint?.() ?? session.taint) === session.taint;
  return {
    ask: authorizedSystemOne(config, session, signal, available),
    async maySummarize(provider: LlmProvider, messages: readonly LlmMessage[]) {
      if (!available()) return false;
      const destination = {
        operation: "compact_history",
        destination: provider.name,
        model: provider.model,
        target_classification: session.taint,
      };
      const verdict = await config.hookRunner.evaluateHook("PRE_OUTPUT", {
        session,
        input: { ...destination, content: JSON.stringify(messages) },
        auditInput: destination,
      });
      return verdict.allowed && verdict.action === "ALLOW" && available();
    },
    available,
  };
}

/** Compact history using sliding-window strategy (no LLM). */
function compactHistoryWithSlidingWindow(
  history: HistoryEntry[],
  compactor: Compactor,
  messagesBefore: number,
  tokensBefore: number,
): CompactResult {
  const compacted = [...compactor.compact(history)];
  history.length = 0;
  history.push(...compacted);
  return {
    messagesBefore,
    messagesAfter: history.length,
    tokensBefore,
    tokensAfter: estimateHistoryTokens(history),
  };
}

/** Compact history using LLM-based summarization. */
async function compactHistoryWithSummarization(
  history: HistoryEntry[],
  compactor: Compactor,
  provider: LlmProvider,
  messagesBefore: number,
  tokensBefore: number,
  signal?: AbortSignal,
  handoffFallback?: readonly HistoryEntry[],
): Promise<CompactResult> {
  const summarized = [...await compactor.summarize(history, provider, signal, handoffFallback)];
  history.length = 0;
  history.push(...summarized);
  return {
    messagesBefore,
    messagesAfter: history.length,
    tokensBefore,
    tokensAfter: estimateHistoryTokens(history),
  };
}

/** Sentinel result for empty conversation history. */
const EMPTY_COMPACT_RESULT: CompactResult = {
  messagesBefore: 0,
  messagesAfter: 0,
  tokensBefore: 0,
  tokensAfter: 0,
};

/** Update the compactor budget to match the provider's context window. */
function alignCompactorBudgetToProvider(
  compactor: Compactor,
  provider: LlmProvider,
  fallbackBudget: number,
): void {
  const budget = provider.contextWindow ?? fallbackBudget;
  compactor.updateBudget(budget);
}

/** Pick the configured summarization route for a classification. */
function selectCompactionRoute(
  providerRegistry: LlmProviderRegistry,
  taint: ClassificationLevel,
) {
  const ordinary = providerRegistry.getForClassification(taint);
  const utility =
    taint === "PUBLIC" && !providerRegistry.requireExactClassification &&
      !providerRegistry.getClassificationOverride?.(taint)
      ? providerRegistry.getPublicCompactionModel?.()
      : undefined;
  return { ordinary, utility, provider: utility ?? ordinary };
}

/**
 * Compact a session's history using summarization or sliding-window fallback.
 *
 * Selects the provider appropriate for the session's taint level to prevent
 * classified data from being sent to a lower-classification provider during
 * summarization. Also adjusts the compactor budget to match the selected
 * provider's context window.
 */
export async function compactSessionHistory(
  sessionId: SessionId,
  histories: Map<string, HistoryEntry[]>,
  providerRegistry: LlmProviderRegistry,
  compactor: Compactor,
  taint: ClassificationLevel,
  signal?: AbortSignal,
  policy?: ReturnType<typeof compactionPolicy>,
): Promise<CompactResult> {
  const history = histories.get(sessionId as string) ?? [];
  if (history.length === 0) return EMPTY_COMPACT_RESULT;

  const messagesBefore = history.length;
  const tokensBefore = estimateHistoryTokens(history);
  providerRegistry = providerRegistry.snapshotForTurn?.() ?? providerRegistry;
  const { ordinary, utility, provider } = selectCompactionRoute(providerRegistry, taint);
  let systemOneFallback: readonly HistoryEntry[] | undefined;
  function localHandoff() {
    const summary = systemOneFallback?.[0] ??
      { role: "user" as const, content: localContinuationHandoff(history) };
    if (typeof summary.content === "string" && summary.content.length <= 8000 &&
      estimateHistoryTokens([summary]) < tokensBefore) {
      history.splice(0, history.length, summary);
    }
    return { messagesBefore, messagesAfter: history.length, tokensBefore, tokensAfter: estimateHistoryTokens(history) };
  }
  // A manual checkpoint may summarize a text prefix only. Retain mixed-media turns and
  // all following exchanges together so a later turn can still use the original bytes.
  const firstMedia = history.findIndex((entry) =>
    typeof entry.content !== "string" &&
    entry.content.some((block) => block.type !== "text")
  );
  if (firstMedia >= 0) {
    const prior = [...history];
    const prefix = prior.slice(0, firstMedia);
    if (
      prefix.length > 2 &&
      !prefix.some((entry) => entry.tool_calls?.length || entry.tool_call_id)
    ) {
      await compactSessionHistory(
        sessionId,
        new Map([[sessionId, prefix]]),
        providerRegistry,
        compactor,
        taint,
        signal,
        policy,
      );
      if (
        prior.length !== history.length ||
        prior.some((entry, i) => entry !== history[i])
      ) throw Error("History changed during compaction");
      history.splice(0, firstMedia, ...prefix);
    }
    return {
      messagesBefore,
      messagesAfter: history.length,
      tokensBefore,
      tokensAfter: estimateHistoryTokens(history),
    };
  }
  const ask = policy?.ask;
  if (ask && history.length > 2) {
    const prior = [...history];
    let compacted: readonly HistoryEntry[] | undefined;
    try {
      if (history.some((entry) => entry.tool_calls?.length)) {
        compacted = await pruneToolHistory(prior, ask);
      } else {
        const content = await selectCheckpointText(prior, ask, compactor.continuationHandoff);
        if (content) compacted = [{ role: "user", content }];
      }
    } catch {
      signal?.throwIfAborted();
      log.debug("System One compaction unavailable");
    }
    signal?.throwIfAborted();
    if (
      prior.length !== history.length ||
      prior.some((entry, i) => history[i] !== entry)
    ) {
      throw new Error("History changed during compaction");
    }
    if (compacted && estimateHistoryTokens(compacted) < tokensBefore) {
      if (compactor.continuationHandoff && provider && compacted.length === 1 &&
        typeof compacted[0].content === "string") {
        systemOneFallback = compacted;
      } else {
        history.splice(0, history.length, ...compacted);
        return {
          messagesBefore,
          messagesAfter: history.length,
          tokensBefore,
          tokensAfter: estimateHistoryTokens(history),
        };
      }
    }
  }

  if (!provider || !policy) {
    if (compactor.continuationHandoff && policy?.available() && history.length > 2) {
      return localHandoff();
    }
    log.debug(
      "No classification-specific provider found, falling back to sliding-window compaction",
      {
        operation: "compactSessionHistory",
        sessionId,
        taint,
        usedClassificationOverride: false,
      },
    );
    return compactHistoryWithSlidingWindow(
      history,
      compactor,
      messagesBefore,
      tokensBefore,
    );
  }
  log.debug("Provider selected for summarization compaction", {
    operation: "compactSessionHistory",
    sessionId,
    taint,
    provider: provider.name,
    usedClassificationOverride: true,
  });
  alignCompactorBudgetToProvider(
    compactor,
    utility && ordinary ? ordinary : provider,
    100_000,
  );
  const denied = new Error("Compaction delivery denied");
  let selected = provider;
  const guarded: LlmProvider = {
    ...provider,
    async complete(messages, tools, options) {
      async function deliver(route: LlmProvider) {
        const allowed = await policy!.maySummarize(route, messages).catch(() => false);
        if (!allowed || !policy!.available()) throw denied;
        const reply = await route.complete(messages, tools, options);
        if (!policy!.available()) throw denied;
        return reply;
      }
      try {
        return await deliver(selected);
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error === denied || !compactor.continuationHandoff || !policy.available() ||
          selected !== utility || !ordinary || ordinary === selected
        ) throw error;
        selected = ordinary;
        return await deliver(selected);
      }
    },
  };
  try {
    return await compactHistoryWithSummarization(
      history,
      compactor,
      guarded,
      messagesBefore,
      tokensBefore,
      signal,
      systemOneFallback,
    );
  } catch (error) {
    if (error !== denied) {
      signal?.throwIfAborted();
      if (compactor.continuationHandoff && policy.available()) return localHandoff();
      throw error;
    }
    return {
      messagesBefore,
      messagesAfter: history.length,
      tokensBefore,
      tokensAfter: estimateHistoryTokens(history),
    };
  }
}

/**
 * Compact history after the provider rejected it as longer than the model's
 * context window.
 *
 * The provider has just shown the local estimate ran low, so this does not
 * wait for the compactor's threshold. It uses the same System One pruning
 * and keyword-summary fallback as {@link autoCompactHistory}. Returns true
 * only when history was replaced by a smaller estimate. Returns false,
 * leaving history unchanged, when nothing can be shrunk or history changed
 * meanwhile. Throws when `signal` aborts.
 */
export async function compactHistoryAfterOverflow(
  history: HistoryEntry[],
  compactor: Compactor,
  config: OrchestratorConfig,
  session: SessionState,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const original = [...history];
  const tokensBefore = estimateHistoryTokens(original);
  // An overhead above any budget forces the existing keyword summary.
  let compacted = compactor.compact(original, Number.POSITIVE_INFINITY);
  const ask = authorizedSystemOne(
    config,
    session,
    signal ?? new AbortController().signal,
    () => config.isToolSessionCurrent?.(session.id) ?? true,
  );
  if (ask && original.length > 2) {
    try {
      let pruned: readonly HistoryEntry[] | undefined;
      if (original.some((entry) => entry.tool_calls?.length)) {
        pruned = await pruneToolHistory(original, ask);
      } else if (
        original.every((entry) =>
          typeof entry.content === "string" &&
          (entry.role === "user" || entry.role === "assistant")
        )
      ) {
        const content = await selectCheckpointText(original.slice(0, -1), ask, compactor.continuationHandoff);
        if (content) pruned = [{ role: "user", content }, original.at(-1)!];
      }
      if (pruned && estimateHistoryTokens(pruned) < tokensBefore) {
        compacted = pruned;
      }
    } catch {
      signal?.throwIfAborted();
      log.debug("System One pruning unavailable after context overflow");
    }
  }
  signal?.throwIfAborted();
  if (
    original.length !== history.length ||
    original.some((entry, index) => history[index] !== entry)
  ) return false;
  if (
    compacted === original || estimateHistoryTokens(compacted) >= tokensBefore
  ) return false;
  history.splice(0, history.length, ...compacted);
  return true;
}

/**
 * Compact a protected (Code worker) history after an explicit context
 * overflow, without any model call.
 *
 * The System One summarizer cannot hold the worker's asynchronous
 * reauthorization across its own provider call and is not the turn's
 * classified route, so protected recovery uses only the deterministic,
 * same-process keyword summary. `authorize` runs after the replacement is
 * computed and immediately before history is changed; a denial, an error or
 * a concurrent history change leaves history untouched. Throws when
 * `signal` aborts.
 */
export async function compactProtectedHistoryAfterOverflow(
  history: HistoryEntry[],
  compactor: Compactor,
  authorize: () => Promise<boolean>,
  signal?: AbortSignal,
): Promise<"compacted" | "unshrinkable" | "denied"> {
  signal?.throwIfAborted();
  const original = [...history];
  const tokensBefore = estimateHistoryTokens(original);
  // An overhead above any budget forces the existing keyword summary.
  const compacted = compactor.compact(original, Number.POSITIVE_INFINITY);
  if (
    compacted === original || estimateHistoryTokens(compacted) >= tokensBefore
  ) return "unshrinkable";
  let allowed: boolean;
  try {
    allowed = await authorize();
  } catch {
    allowed = false;
  }
  signal?.throwIfAborted();
  if (!allowed) return "denied";
  if (
    original.length !== history.length ||
    original.some((entry, index) => history[index] !== entry)
  ) return "unshrinkable";
  history.splice(0, history.length, ...compacted);
  return "compacted";
}

/** Both auxiliary and ordinary deliveries must pass the current Code worker grant. */
function handoffPolicy(
  config: OrchestratorConfig,
  session: SessionState,
  signal: AbortSignal,
  toolCalls: boolean,
) {
  let denied = false;
  const current = () => !denied && (config.isToolSessionCurrent?.(session.id) ?? true);
  const hookRunner: OrchestratorConfig["hookRunner"] = {
    ...config.hookRunner,
    async evaluateHook(hook, context) {
      try {
        const verdict = await config.hookRunner.evaluateHook(hook, context);
        const allowed = verdict.allowed && verdict.action === "ALLOW" && current() &&
          (!config.reauthorizeContextOverflow || await config.reauthorizeContextOverflow(signal) === true);
        if (allowed) return verdict;
      } catch {
        signal.throwIfAborted();
      }
      // A rejected delivery ends external attempts for this compaction.
      denied = true;
      log.warn("Code auto-compaction delivery denied", {
        operation: context.input.operation,
        sessionId: session.id,
        destination: context.input.destination,
      });
      throw new Error("Code auto-compaction delivery denied");
    },
  };
  const policy = compactionPolicy({ ...config, hookRunner }, session, signal, current);
  // Native calls require a handoff. System One would prune their pairs instead.
  return toolCalls ? { ...policy, ask: undefined } : policy;
}

/**
 * Summarize everything before the retained active exchange through the same
 * System One selection, classified route and local fallback as manual
 * compaction. Returns undefined when no handoff was produced.
 */
async function summarizeHandoffPrefix(
  history: readonly HistoryEntry[],
  local: readonly HistoryEntry[],
  config: OrchestratorConfig,
  session: SessionState,
  signal: AbortSignal,
): Promise<readonly HistoryEntry[] | undefined> {
  const keep = local.slice(1);
  const source = history.filter((entry) => !keep.includes(entry));
  if (source.length <= 2) return;
  const taint = config.getSessionTaint?.() ?? session.taint;
  const toolCalls = source.some((entry) => entry.tool_calls?.length);
  const prefix = [...source];
  await compactSessionHistory(
    session.id,
    new Map([[session.id as string, prefix]]),
    config.providerRegistry,
    createCompactor({ continuationHandoff: true }),
    taint,
    signal,
    handoffPolicy(config, { ...session, taint }, signal, toolCalls),
  );
  const [summary] = prefix;
  if (
    prefix.length !== 1 || source.includes(summary) ||
    !isContinuationCheckpoint(summary)
  ) return;
  return [summary, ...keep];
}

/**
 * Replace a Code history with the model handoff plus the retained active
 * exchange, or with the local handoff when the model handoff is denied or
 * unavailable. Leaves history alone if it changed meanwhile; throws on abort.
 */
async function replaceWithContinuationHandoff(
  history: HistoryEntry[],
  local: readonly HistoryEntry[],
  config: OrchestratorConfig,
  session: SessionState,
  signal?: AbortSignal,
): Promise<void> {
  const original = [...history];
  let replacement: readonly HistoryEntry[] | undefined;
  try {
    replacement = await summarizeHandoffPrefix(
      original,
      local,
      config,
      session,
      signal ?? new AbortController().signal,
    );
  } catch (err) {
    signal?.throwIfAborted();
    log.warn("Code auto-compaction model handoff unavailable", {
      operation: "autoCompactHistory",
      sessionId: session.id,
      err,
    });
  }
  signal?.throwIfAborted();
  if (
    original.length !== history.length ||
    original.some((entry, index) => history[index] !== entry)
  ) return;
  log.debug("Code auto-compaction handoff selected", {
    operation: "autoCompactHistory",
    sessionId: session.id,
    source: replacement ? "shared_compaction" : "local_handoff",
  });
  history.splice(0, history.length, ...(replacement ?? local));
}

/** Auto-compact history if approaching context limits. */
export async function autoCompactHistory(
  history: HistoryEntry[],
  compactor: Compactor,
  config: OrchestratorConfig,
  systemPromptTokens: number,
  session: SessionState,
  signal?: AbortSignal,
): Promise<void> {
  let compacted = compactor.compact(history, systemPromptTokens);
  if (compacted === history) return;
  if (compactor.continuationHandoff) {
    return await replaceWithContinuationHandoff(history, compacted, config, session, signal);
  }
  const ask = authorizedSystemOne(
    config,
    session,
    signal ?? new AbortController().signal,
    () => config.isToolSessionCurrent?.(session.id) ?? true,
  );
  if (ask) {
    const original = [...history];
    try {
      let pruned: readonly HistoryEntry[] = original;
      if (original.some(entry => entry.tool_calls?.length)) {
        pruned = await pruneToolHistory(original, ask);
      } else if (
        original.every((entry) =>
          typeof entry.content === "string" &&
          (entry.role === "user" || entry.role === "assistant")
        )
      ) {
        const recent = original.at(-1)!;
        const content = await selectCheckpointText(original.slice(0, -1), ask, compactor.continuationHandoff);
        if (content) pruned = [{ role: "user", content }, recent];
      }
      // Use the paired transcript only when it fits the current context window.
      if (compactor.compact(pruned, systemPromptTokens) === pruned) compacted = pruned;
    } catch {
      signal?.throwIfAborted();
      log.debug("System One pruning unavailable");
    }
    signal?.throwIfAborted();
    if (
      original.length !== history.length ||
      original.some((entry, index) => history[index] !== entry)
    ) return;
  }
  history.splice(0, history.length, ...compacted);
}
