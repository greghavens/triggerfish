/**
 * Code's adapter for the pinned upstream `session.generate` endpoint.
 *
 * One transient, tool-free model completion over the current committed
 * context of an existing, published Code session. Like upstream
 * `SessionGenerate.generate` with history and without `system`, `model` or
 * `output`, it:
 *
 * - adds no message, turn, receipt, queue entry, lifecycle or session-log
 *   event, and takes no worktree lock, so a running turn is not disturbed;
 * - uses the session's own route (saved model, reviewed agent profile and
 *   the existing fallback) resolved by the caller, never a request override;
 * - records its token usage and reported cost with the session's usage as a
 *   separate generate record that is not counted as a prompt or turn.
 *
 * The model is offered no tools and any tool call it returns is ignored.
 * Only the visible completion text is returned; provider reasoning is never
 * read, stored or returned.
 * @module
 */

import type { ConversationRecord, MessageStore } from "../core/conversation/mod.ts";
import type { HookRunner } from "../core/policy/hooks/hook_types.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import type { LlmMessage, LlmProvider, LlmProviderRegistry } from "../core/types/llm.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import {
  type ChannelId,
  restoreSession,
  type SessionId,
  updateTaint,
  type UserId,
} from "../core/types/session.ts";
import { publishedProjectSession } from "./project_transcripts.ts";
import {
  isStoredSkillActivation,
  projectStoredSkillActivation,
} from "../core/conversation/skill_activation.ts";
import { codeGenerateUsageRecord, recordCodeUsage } from "./code_usage.ts";

/** Owner Code RPC name matching the pinned upstream endpoint. */
export const codeSessionGenerateAction = "session.generate";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const requestFields = new Set([
  "action",
  "project",
  "worktree",
  "session",
  "prompt",
  "clipboard",
]);

export type CodeSessionGenerateErrorCode =
  | "invalid"
  | "not_found"
  | "unavailable";

/** A generation failure whose message is safe to show to the owner. */
export class CodeSessionGenerateError extends Error {
  override name = "CodeSessionGenerateError";
  constructor(readonly code: CodeSessionGenerateErrorCode, message: string) {
    super(message);
  }
}

/** The session's approved model route, resolved exactly as for its next turn. */
export interface CodeSessionGenerateRoute {
  readonly registry: LlmProviderRegistry;
  /** The reviewed agent profile's rendered system section, if one is selected. */
  readonly profilePrompt?: string;
  /** Recheck the saved selection and its current approval before using the route. */
  readonly current: () => boolean | Promise<boolean>;
}

export interface CodeSessionGenerateOptions {
  readonly request: Readonly<Record<string, unknown>>;
  readonly channelPrefix: string;
  readonly classification: ClassificationLevel;
  readonly storage: StorageProvider;
  readonly messages: Pick<MessageStore, "loadActive">;
  readonly hookRunner?: Pick<HookRunner, "evaluateHook">;
  /** Owner, repository and checkout reauthorization. Throws when no longer authorized. */
  readonly reauthorize: () => Promise<void>;
  readonly current: () => boolean;
  readonly signal?: AbortSignal;
  /** Workspace input classification policy for clipboard and uploaded text. */
  readonly checkInput: (clipboard: boolean, upload: boolean) => void;
  /** Resolve the session's saved model, reviewed agent and fallback route. */
  readonly route: (channel: string) => Promise<CodeSessionGenerateRoute>;
  /** Project instructions and instruction entries the session's turns see. */
  readonly instructions: (channel: string) => Promise<readonly string[]>;
}

/** Upstream `SessionGenerateResponse` data. */
export interface CodeSessionGenerateResult {
  readonly text: string;
  readonly tokens: {
    readonly input: number;
    readonly output: number;
    readonly reasoning: number;
    readonly cache: { readonly read: number; readonly write: number };
  };
  readonly cost: number;
}

const generationInstruction =
  "Answer the owner's request below from this Code session's conversation. " +
  "This is a single text reply outside the conversation: no tools are available, " +
  "so do not request tool calls or claim to have read files, run commands or changed anything.";

function parseRequest(request: Readonly<Record<string, unknown>>) {
  // Upstream accepts only a prompt: no model, agent, system, history, output or tools.
  if (Object.keys(request).some((key) => !requestFields.has(key))) {
    throw new CodeSessionGenerateError(
      "invalid",
      "Code session generation accepts only a prompt.",
    );
  }
  const session = request.session;
  if (typeof session !== "string" || !uuid.test(session)) {
    throw new CodeSessionGenerateError("invalid", "Choose an existing Code session.");
  }
  const prompt = request.prompt;
  if (
    typeof prompt !== "string" || !prompt.trim() || prompt.length > 100_000 ||
    !prompt.isWellFormed()
  ) {
    throw new CodeSessionGenerateError("invalid", "Enter a prompt to generate from.");
  }
  if (request.clipboard !== undefined && typeof request.clipboard !== "boolean") {
    throw new CodeSessionGenerateError("invalid", "Invalid clipboard flag.");
  }
  return { session, prompt, clipboard: request.clipboard === true };
}

/**
 * The same committed records a turn restores, as text only: the latest
 * authorized checkpoint and what follows it, without tool exchanges,
 * redirected drafts, provider reasoning or attachment bytes. A skill's
 * instructions are never part of it: an activation is its bounded marker.
 */
export function codeGenerateHistory(
  records: readonly ConversationRecord[],
  classification: ClassificationLevel,
): LlmMessage[] {
  const sorted = [...records].sort((left, right) => left.sequence - right.sequence);
  // Any record above the workspace classification makes the session unavailable here.
  if (sorted.some((record) => !canFlowTo(record.classification, classification))) {
    throw new CodeSessionGenerateError(
      "unavailable",
      "The Code session holds context above this workspace classification.",
    );
  }
  const summary = sorted.findLast((record) =>
    record.role === "compaction_summary" && record.compaction
  );
  const through = summary?.compaction?.throughSequence;
  const selected = summary && through !== undefined
    ? [
      summary,
      ...sorted.filter((record) =>
        record.role !== "compaction_summary" && record.sequence > through
      ),
    ]
    : sorted.filter((record) =>
      record.role !== "compaction_summary" ||
      (!record.compaction && !record.content.startsWith("[Compaction]"))
    );
  return selected.flatMap((record): LlmMessage[] => {
    if (record.workerResultId) {
      return [{
        role: "assistant",
        content: JSON.stringify({
          source: "background_worker",
          workerId: record.workerResultId,
          report: record.content,
        }),
      }];
    }
    switch (record.role) {
      case "user":
        // An earlier full skill activation message is sent as its marker only.
        return [{
          role: "user",
          content: isStoredSkillActivation(record.content)
            ? projectStoredSkillActivation(record.content)
            : record.vision_text ?? record.content,
        }];
      case "assistant":
        return record.reviewRedirected || record.tool_calls?.length
          ? []
          : [{ role: "assistant", content: record.content }];
      case "compaction_summary":
        return [{ role: "user", content: `[CONTEXT SUMMARY]\n${record.content}` }];
      default:
        return [];
    }
  });
}

function sessionRecord(raw: string | null) {
  let record: { id?: unknown; archived?: unknown } | undefined;
  try {
    record = raw ? JSON.parse(raw) : undefined;
  } catch {
    record = undefined;
  }
  if (
    !record || record.archived === true || typeof record.id !== "string" ||
    !uuid.test(record.id)
  ) return undefined;
  return record.id;
}

function selectProvider(registry: LlmProviderRegistry, level: ClassificationLevel) {
  return registry.getForClassification(level) ??
    (registry.requireExactClassification ? undefined : registry.getDefault());
}

/** Serve one owner `session.generate` request after the Code endpoint was authorized. */
export async function generateCodeSession(
  options: CodeSessionGenerateOptions,
): Promise<{ readonly data: CodeSessionGenerateResult }> {
  const { classification, storage, signal } = options;
  const input = parseRequest(options.request);
  options.checkInput(input.clipboard, false);
  const hooks = options.hookRunner;
  if (!hooks) {
    throw new CodeSessionGenerateError("unavailable", "Code session generation is unavailable.");
  }
  const channel = options.channelPrefix + input.session;
  const pointer = "session-id:" + channel;
  const live = () => options.current() && !signal?.aborted;

  // Reauthorize and require the same published, unarchived session.
  let binding: string | null = null;
  const authorize = async () => {
    await options.reauthorize();
    const raw = await publishedProjectSession(storage, pointer);
    if (binding === null) {
      if (!sessionRecord(raw)) {
        throw new CodeSessionGenerateError("not_found", "The coding session was not found.");
      }
      binding = raw;
    } else if (raw !== binding) {
      throw new CodeSessionGenerateError("unavailable", "The Code session changed.");
    }
    if (!live()) throw new CodeSessionGenerateError("unavailable", "The Code request ended.");
  };
  await authorize();
  const runtimeId = sessionRecord(binding)!;

  const route = await options.route(channel);
  const history = codeGenerateHistory(
    await options.messages.loadActive(runtimeId, { resumeWindowDays: Infinity }),
    classification,
  );
  const system = [
    generationInstruction,
    ...(route.profilePrompt ? [route.profilePrompt] : []),
    ...await options.instructions(channel),
  ].join("\n\n");
  const session = updateTaint(
    restoreSession({
      id: runtimeId as SessionId,
      channelId: channel as ChannelId,
      userId: "owner" as UserId,
    }),
    classification,
    "Code session generation",
  );

  // Input policy: the owner's prompt enters model context like a turn's message.
  const admitted = await hooks.evaluateHook("PRE_CONTEXT_INJECTION", {
    session,
    input: { content: input.prompt, source_type: "OWNER" },
    auditInput: { source_type: "OWNER" },
  });
  if (!admitted.allowed) {
    throw new CodeSessionGenerateError("unavailable", "Input blocked by policy.");
  }

  const registry = route.registry.snapshotForTurn?.() ?? route.registry;
  const provider: LlmProvider | undefined = selectProvider(registry, classification);
  if (!provider) {
    throw new CodeSessionGenerateError(
      "unavailable",
      "No approved model route is available for this repository classification.",
    );
  }
  const messages: LlmMessage[] = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: input.prompt },
  ];

  // Output policy at the model destination, after a final reauthorization.
  await authorize();
  const destination = {
    operation: "session_generate",
    destination: provider.name,
    model: provider.model,
    target_classification: classification,
  };
  const outbound = await hooks.evaluateHook("PRE_OUTPUT", {
    session,
    input: { ...destination, content: JSON.stringify(messages) },
    auditInput: destination,
  });
  if (
    !outbound.allowed || outbound.action !== "ALLOW" || !await route.current() ||
    selectProvider(registry, classification) !== provider
  ) {
    throw new CodeSessionGenerateError("unavailable", "Code session generation was blocked by policy.");
  }
  await authorize();
  if (!await route.current() || !live()) {
    throw new CodeSessionGenerateError("unavailable", "The session model route changed.");
  }
  const completion = await provider.complete(messages, [], {
    signal,
    sessionId: runtimeId,
    requestPurpose: "session-generate",
    modelUsageClassification: classification,
  });
  signal?.throwIfAborted();

  const usage = completion.usage;
  // The call was made; its cost counts toward the session even if output is
  // withheld. Like upstream `UsageRecorded` with `source: "generate"`, it is
  // stored apart from turns, and only while this runtime session is still
  // published (following a committed move, never a deletion).
  try {
    await recordCodeUsage(
      storage,
      channel,
      runtimeId,
      codeGenerateUsageRecord({
        ...usage,
        ...(usage.reportedCostUsd !== undefined && { estimatedCostUsd: undefined }),
        calls: [{
          at: new Date().toISOString(),
          provider: provider.name,
          ...(provider.model && { model: provider.model }),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...(usage.cachedInputTokens !== undefined && { cachedInputTokens: usage.cachedInputTokens }),
          ...(usage.cacheWriteInputTokens !== undefined && { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
          ...(usage.reasoningTokens !== undefined && { reasoningTokens: usage.reasoningTokens }),
          ...(usage.reportedCostUsd !== undefined ? { reportedCostUsd: usage.reportedCostUsd } :
            usage.estimatedCostUsd !== undefined && {
              estimatedCostUsd: usage.estimatedCostUsd,
              costEstimateAsOf: usage.costEstimateAsOf,
            }),
          ...(provider.contextWindow !== undefined && { contextWindow: provider.contextWindow }),
          toolsOffered: 0,
          toolCallsRequested: completion.toolCalls.length,
        }],
      }),
    );
  } catch {
    // Usage evidence is independent of the generated reply.
  }

  // Only visible text is returned. Reasoning fields are never read.
  const text = redactCredentialText(completion.content);
  await authorize();
  const delivered = await hooks.evaluateHook("PRE_OUTPUT", {
    session,
    input: { content: text, destination: "owner_chat", target_classification: classification },
    auditInput: { destination: "owner_chat", target_classification: classification },
  });
  if (!delivered.allowed || delivered.action !== "ALLOW" || !await route.current()) {
    throw new CodeSessionGenerateError("unavailable", "Output blocked by policy.");
  }
  await authorize();
  if (!await route.current() || !live()) {
    throw new CodeSessionGenerateError("unavailable", "The session model route changed.");
  }
  return {
    data: {
      text,
      tokens: {
        input: usage.inputTokens,
        output: usage.outputTokens,
        reasoning: usage.reasoningTokens ?? 0,
        cache: {
          read: usage.cachedInputTokens ?? 0,
          write: usage.cacheWriteInputTokens ?? 0,
        },
      },
      cost: usage.reportedCostUsd ?? 0,
      ...(usage.reportedCostUsd === undefined && usage.estimatedCostUsd !== undefined && {
        estimatedCostUsd: usage.estimatedCostUsd,
        costEstimateAsOf: usage.costEstimateAsOf,
      }),
    },
  };
}
