/**
 * Code session context usage and usage statistics.
 *
 * Follows the pinned upstream `session.contextUsage` endpoint and
 * `SessionStats.Info` schema as far as the stored evidence supports them.
 * Evidence is the provider-reported token usage of completed Code turns,
 * kept under `coding-usage:<channel>`. Records hold counts and route names
 * only: never prompts, tool arguments, tool results, or credentials.
 *
 * @module gateway/code_usage
 */

import type { LlmUsage } from "../core/types/llm_usage.ts";
import type { ModelCallUsage } from "../core/types/orchestrator.ts";
import type {
  StorageCompareAndSet,
  StorageProvider,
} from "../core/storage/provider.ts";
import { movedCodeSession } from "./code_session_move.ts";

/** Storage key prefix shared with the Code project service. */
export const codeUsagePrefix = "coding-usage:";
/** Turns and compaction markers retained per session. */
export const codeUsageRetention = 50;

// Plain route identifiers only: no "@" or "//", so URLs and userinfo cannot pass.
const routeName = /^(?!.*\/\/)[\w.:/+-]{1,128}$/;
const toolName = /^[\w.:-]{1,128}$/;
const maxToolNames = 64;
const maxToolDurationSamples = 128;
const maxContextSteps = 100;

/** Tool activity seen during one turn. It holds names and counts, never arguments or results. */
export interface CodeToolTally {
  readonly name: string;
  /** Tool calls dispatched. */
  readonly calls: number;
  /** Results returned to the model. */
  readonly results: number;
  /** Results that were blocked or withheld by policy. */
  readonly blocked: number;
  readonly errors?: number;
  /** Authorized completed dispatch timings, in milliseconds. */
  readonly durationsMs?: readonly number[];
}

/** Stored record for one completed turn. */
export interface CodeTurnUsageRecord extends LlmUsage {
  readonly v: 2;
  readonly kind: "turn";
  readonly at: string;
  readonly elapsedMs: number;
  readonly calls: readonly ModelCallUsage[];
  readonly tools: readonly CodeToolTally[];
}

/** Stored marker for a compaction that started a new context epoch. */
export interface CodeCompactionRecord {
  readonly v: 2;
  readonly kind: "compaction";
  readonly at: string;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
}

/**
 * Stored usage of one transient `session.generate` call. Like upstream
 * `UsageRecorded` with `source: "generate"`, it is cost evidence only: it is
 * not a prompt, turn or step of the conversation.
 */
export interface CodeGenerateUsageRecord extends LlmUsage {
  readonly v: 2;
  readonly kind: "generate";
  readonly at: string;
  readonly calls: readonly ModelCallUsage[];
}

export type CodeUsageRecord =
  | CodeTurnUsageRecord
  | CodeCompactionRecord
  | CodeGenerateUsageRecord;

/** Normalized view of any stored record, old or new. */
type ParsedRecord =
  | {
    readonly kind: "turn";
    readonly at: number;
    readonly totals: Totals;
    /** Undefined for records saved before per-call evidence existed. */
    readonly calls?: readonly ModelCallUsage[];
    readonly tools?: readonly CodeToolTally[];
  }
  | {
    readonly kind: "generate";
    readonly at: number;
    readonly totals: Totals;
    readonly calls: readonly ModelCallUsage[];
  }
  | { readonly kind: "compaction"; readonly at: number };

interface Totals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  estimatedCostUsd?: number;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const money = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const zero = (): Totals => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
});

/** Count tool activity and take bounded samples from authorized results. */
export function createCodeToolTally() {
  const tallies = new Map<
    string,
    { calls: number; results: number; blocked: number; errors: number; durationsMs?: number[] }
  >();
  let timedResults = 0;
  const entry = (name: unknown) => {
    let key = typeof name === "string" && toolName.test(name) ? name : "other";
    // Bound the record size; names beyond the limit are pooled.
    if (!tallies.has(key) && tallies.size >= maxToolNames) key = "other";
    let tally = tallies.get(key);
    if (!tally) tallies.set(key, tally = { calls: 0, results: 0, blocked: 0, errors: 0 });
    return tally;
  };
  return {
    observe(event: {
      readonly type: string;
      readonly name?: unknown;
      readonly blocked?: unknown;
      readonly failed?: unknown;
      readonly elapsedMs?: unknown;
    }) {
      if (event.type === "tool_call") entry(event.name).calls++;
      else if (event.type === "tool_result") {
        const tally = entry(event.name);
        tally.results++;
        if (event.blocked === true) tally.blocked++;
        else {
          if (event.failed === true) tally.errors++;
          if (timedResults < maxToolDurationSamples && count(event.elapsedMs)) {
            (tally.durationsMs ??= []).push(event.elapsedMs);
            timedResults++;
          }
        }
      }
    },
    snapshot(): CodeToolTally[] {
      return [...tallies].map(([name, tally]) => ({
        name,
        ...tally,
        ...(tally.durationsMs && { durationsMs: [...tally.durationsMs] }),
      }));
    },
  };
}

/** Build the stored record for a completed turn from the shared turn usage. */
export function codeTurnUsageRecord(
  usage: LlmUsage & { readonly calls?: readonly ModelCallUsage[] },
  elapsedMs: number,
  tools: readonly CodeToolTally[],
  at = new Date(),
): CodeTurnUsageRecord {
  return {
    v: 2,
    kind: "turn",
    at: at.toISOString(),
    elapsedMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined &&
      { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage.cacheWriteInputTokens !== undefined && { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
    ...(usage.reasoningTokens !== undefined &&
      { reasoningTokens: usage.reasoningTokens }),
    ...(usage.reportedCostUsd !== undefined &&
      { reportedCostUsd: usage.reportedCostUsd }),
    ...(money(usage.estimatedCostUsd) && { estimatedCostUsd: usage.estimatedCostUsd }),
    calls: (usage.calls ?? []).map(sanitizeCall).filter(isCall),
    tools: sanitizeTools(tools) ?? [],
  };
}

/** Build the stored record for one `session.generate` call. */
export function codeGenerateUsageRecord(
  usage: LlmUsage & { readonly calls?: readonly ModelCallUsage[] },
  at = new Date(),
): CodeGenerateUsageRecord {
  const {
    kind: _kind,
    elapsedMs: _elapsed,
    tools: _tools,
    ...evidence
  } = codeTurnUsageRecord(usage, 0, [], at);
  return { ...evidence, kind: "generate" };
}

/** Append a record to a session's stored usage, keeping the retention bound. */
export function appendCodeUsage(
  stored: string | null,
  record: CodeUsageRecord,
): string {
  let previous: unknown[] = [];
  try {
    const parsed = JSON.parse(stored ?? "[]");
    if (Array.isArray(parsed)) previous = parsed;
  } catch {
    // A damaged history is replaced rather than blocking new evidence.
  }
  const records = [...previous, record];
  const retained = records.slice(-codeUsageRetention);
  const latestBoundary = records.findLast((entry) =>
    entry !== null && typeof entry === "object" && "kind" in entry && entry.kind === "compaction"
  );
  if (latestBoundary && !retained.includes(latestBoundary)) retained[0] = latestBoundary;
  return JSON.stringify(retained);
}

// Transcript lifecycle markers owned by `project_transcripts.ts`. A pending
// import or deletion, or a completed deletion, closes the session's usage.
const sessionLifecycleMarkers = [
  "project:transcript-staging:",
  "project:transcript-deleting:",
  "project:transcript-deleted:",
] as const;
const usageAppendAttempts = 8;

/**
 * Append a record to the usage of the Code session bound to `runtimeId`.
 *
 * The usage key is compared and set in one storage batch together with the
 * session pointer and its lifecycle markers, so a concurrent turn, compaction
 * or generation append is retried instead of overwritten, a pending or
 * completed deletion is never followed by a recreated usage key, and a move
 * either fails its own compare-and-set or is followed to the destination.
 *
 * Returns the channel the record was stored under, or `undefined` when the
 * session is no longer published under this runtime ID.
 */
export async function recordCodeUsage(
  storage: StorageProvider,
  channel: string,
  runtimeId: string,
  record: CodeUsageRecord,
): Promise<string | undefined> {
  if (!storage.compareAndSetBatch) return undefined;
  let scope = channel;
  const visited = new Set<string>();
  for (let attempt = 0; attempt < usageAppendAttempts; attempt++) {
    const pointer = "session-id:" + scope;
    const markers = sessionLifecycleMarkers.map((prefix) => prefix + pointer);
    const raw = await storage.get(pointer);
    for (const marker of markers) {
      if (await storage.get(marker) !== null) return undefined;
    }
    if (raw === null) {
      // A committed move leaves a forward pointer at the old location.
      visited.add(scope);
      const moved = await movedCodeSession(storage, scope);
      if (moved === null || visited.has(moved)) return undefined;
      scope = moved;
      continue;
    }
    let id: unknown;
    try {
      id = JSON.parse(raw)?.id;
    } catch {
      return undefined;
    }
    if (id !== runtimeId) return undefined;
    const key = codeUsagePrefix + scope;
    const stored = await storage.get(key);
    const next = appendCodeUsage(stored, record);
    const batch: StorageCompareAndSet[] = [
      { key: pointer, expected: raw, value: raw },
      ...markers.map((marker) => ({ key: marker, expected: null, value: null })),
      { key, expected: stored, value: next },
    ];
    if (await storage.compareAndSetBatch(batch)) return scope;
  }
  return undefined;
}

const isCall = (call: ModelCallUsage | undefined): call is ModelCallUsage =>
  call !== undefined;

/** Re-check a stored call so damaged or foreign data cannot reach a report. */
function sanitizeCall(value: unknown): ModelCallUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const call = value as Record<string, unknown>;
  if (
    typeof call.at !== "string" || Number.isNaN(Date.parse(call.at)) ||
    !count(call.inputTokens) || !count(call.outputTokens)
  ) return undefined;
  const provider = typeof call.provider === "string" &&
      routeName.test(call.provider)
    ? call.provider
    : "unknown";
  return {
    at: new Date(Date.parse(call.at)).toISOString(),
    provider,
    ...(typeof call.model === "string" && routeName.test(call.model) &&
      { model: call.model }),
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    ...(count(call.cachedInputTokens) &&
      { cachedInputTokens: call.cachedInputTokens }),
    ...(count(call.cacheWriteInputTokens) && { cacheWriteInputTokens: call.cacheWriteInputTokens }),
    ...(count(call.reasoningTokens) &&
      { reasoningTokens: call.reasoningTokens }),
    ...(money(call.reportedCostUsd) ? { reportedCostUsd: call.reportedCostUsd } :
      money(call.estimatedCostUsd) && typeof call.costEstimateAsOf === "string" &&
      Number.isFinite(Date.parse(call.costEstimateAsOf)) && {
        estimatedCostUsd: call.estimatedCostUsd,
        costEstimateAsOf: new Date(call.costEstimateAsOf).toISOString(),
      }),
    ...(count(call.contextWindow) && call.contextWindow > 0 &&
      { contextWindow: call.contextWindow }),
    ...(count(call.systemTokensEstimate) &&
      { systemTokensEstimate: call.systemTokensEstimate }),
    ...(count(call.toolSchemaTokensEstimate) &&
      { toolSchemaTokensEstimate: call.toolSchemaTokensEstimate }),
    ...(count(call.toolsOffered) && { toolsOffered: call.toolsOffered }),
    toolCallsRequested: count(call.toolCallsRequested)
      ? call.toolCallsRequested
      : 0,
  };
}

function sanitizeTools(value: unknown): CodeToolTally[] | undefined {
  if (!Array.isArray(value)) return undefined;
  let remainingDurations = maxToolDurationSamples;
  return value.slice(0, maxToolNames + 1).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const tool = item as Record<string, unknown>;
    if (!count(tool.calls) || !count(tool.results) || !count(tool.blocked)) {
      return [];
    }
    const blocked = Math.min(tool.blocked, tool.results);
    const durationsMs = Array.isArray(tool.durationsMs) && remainingDurations
      ? tool.durationsMs.slice(0, maxToolDurationSamples).filter(count)
        .slice(0, Math.min(remainingDurations, tool.results - blocked))
      : [];
    remainingDurations -= durationsMs.length;
    return [{
      name: typeof tool.name === "string" && toolName.test(tool.name)
        ? tool.name
        : "other",
      calls: tool.calls,
      results: tool.results,
      blocked,
      ...(count(tool.errors) && { errors: Math.min(tool.errors, tool.results - blocked) }),
      ...(durationsMs.length && { durationsMs }),
    }];
  });
}

/**
 * Parse stored usage. Records saved before per-call evidence existed are kept
 * as turns with totals only. Their steps, models and tools are unknown and are
 * reported as such, never inferred.
 */
export function parseCodeUsage(stored: string | null): ParsedRecord[] {
  let raw: unknown;
  try {
    raw = JSON.parse(stored ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): ParsedRecord[] => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const at = typeof record.at === "string" ? Date.parse(record.at) : NaN;
    if (Number.isNaN(at)) return [];
    if (record.kind === "compaction") return [{ kind: "compaction", at }];
    if (!count(record.inputTokens) || !count(record.outputTokens)) return [];
    const totals: Totals = {
      input: record.inputTokens,
      output: record.outputTokens,
      reasoning: count(record.reasoningTokens) ? record.reasoningTokens : 0,
      cacheRead: count(record.cachedInputTokens) ? record.cachedInputTokens : 0,
      cacheWrite: count(record.cacheWriteInputTokens) ? record.cacheWriteInputTokens : 0,
      cost: money(record.reportedCostUsd) ? record.reportedCostUsd : 0,
      ...(money(record.estimatedCostUsd) && { estimatedCostUsd: record.estimatedCostUsd }),
    };
    if (record.kind === "generate") {
      return [{
        kind: "generate",
        at,
        totals,
        calls: (Array.isArray(record.calls) ? record.calls as unknown[] : [])
          .map(sanitizeCall).filter(isCall),
      }];
    }
    const evidence = record.v === 2 && Array.isArray(record.calls);
    return [{
      kind: "turn",
      at,
      totals,
      ...(evidence && {
        calls: (record.calls as unknown[]).map(sanitizeCall).filter(isCall),
        tools: sanitizeTools(record.tools) ?? [],
      }),
    }];
  });
}

// ─── Queries ────────────────────────────────────────────────────────────────

export type CodeUsageToolMode = "none" | "summary" | "detail";

export interface CodeStatsQuery {
  readonly from?: number;
  readonly to?: number;
  readonly timezone: string;
  readonly tools: CodeUsageToolMode;
}

export interface CodeContextQuery {
  readonly topItems: number;
}

/** Thrown for a malformed usage query; its message is safe to show. */
export class CodeUsageQueryError extends Error {}

const millis = (value: unknown, label: string): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = typeof value === "string" && /^\d{1,16}$/.test(value)
    ? Number(value)
    : value;
  if (!count(parsed)) {
    throw new CodeUsageQueryError(`Invalid usage ${label}.`);
  }
  return parsed;
};

/** Validate `session.stats` query parameters. */
export function parseCodeStatsQuery(
  request: Readonly<Record<string, unknown>>,
): CodeStatsQuery {
  const from = millis(request.from, "start");
  const to = millis(request.to, "end");
  if (from !== undefined && to !== undefined && from >= to) {
    throw new CodeUsageQueryError("The usage range must end after it starts.");
  }
  const timezone = request.timezone ?? "UTC";
  if (typeof timezone !== "string" || timezone.length > 64) {
    throw new CodeUsageQueryError("Invalid usage time zone.");
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
  } catch {
    throw new CodeUsageQueryError("Invalid usage time zone.");
  }
  const tools = request.tools ?? "summary";
  if (tools !== "none" && tools !== "summary" && tools !== "detail") {
    throw new CodeUsageQueryError("Invalid usage tool mode.");
  }
  return {
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
    timezone,
    tools,
  };
}

/** Validate `session.contextUsage` query parameters. */
export function parseCodeContextQuery(
  request: Readonly<Record<string, unknown>>,
): CodeContextQuery {
  if (request.includeText === true || request.includeText === "true") {
    throw new CodeUsageQueryError(
      "Code usage never includes prompt or tool text.",
    );
  }
  const raw = request.topItems ?? 12;
  const topItems = typeof raw === "string" && /^\d{1,2}$/.test(raw)
    ? Number(raw)
    : raw;
  if (!count(topItems) || topItems < 1 || topItems > 50) {
    throw new CodeUsageQueryError("Choose between 1 and 50 top items.");
  }
  return { topItems };
}

// ─── Stats ──────────────────────────────────────────────────────────────────

/** Metrics this implementation cannot report from its evidence. */
export const codeStatsUnavailable = [
  "subagents: Code turns do not record child sessions; always 0.",
  "Cache totals include only calls for which the provider reported cache usage.",
  "Tool detail medians use up to 128 authorized timings per turn. Legacy records and missing timings are omitted.",
  "tools.failed: older records distinguish only policy-blocked or withheld results.",
  "Failed, stopped and interrupted turns are not recorded.",
  "Reports cover up to the latest 50 retained records per session and up to 200 sessions per workspace query.",
  "session.generate calls count toward tokens and cost only, not prompts, steps, models or activity.",
] as const;

function dayFormatter(timezone: string) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (at: number) => {
    const parts = Object.fromEntries(
      format.formatToParts(new Date(at)).map((part) => [part.type, part.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

function previousDay(date: string): string {
  const day = new Date(date + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

const tokenInfo = (totals: Totals) => ({
  input: totals.input,
  output: totals.output,
  reasoning: totals.reasoning,
  cache: { read: totals.cacheRead, write: totals.cacheWrite },
});

function addCall(totals: Totals, call: ModelCallUsage) {
  totals.input += call.inputTokens;
  totals.output += call.outputTokens;
  totals.reasoning += call.reasoningTokens ?? 0;
  totals.cacheRead += call.cachedInputTokens ?? 0;
  totals.cacheWrite += call.cacheWriteInputTokens ?? 0;
  totals.cost += call.reportedCostUsd ?? 0;
  addEstimatedCost(totals, call.estimatedCostUsd);
}

function addEstimatedCost(totals: Totals, usd: number | undefined) {
  if (usd !== undefined) totals.estimatedCostUsd = (totals.estimatedCostUsd ?? 0) + usd;
}

function estimateEvidence(totals: Totals) {
  return totals.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: totals.estimatedCostUsd };
}

function durationMedian(durations: number[]): number | undefined {
  if (!durations.length) return;
  const sorted = durations.sort((left, right) => left - right);
  const midpoint = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[midpoint]
    : sorted[midpoint - 1] + (sorted[midpoint] - sorted[midpoint - 1]) / 2;
}

/**
 * Aggregate stored sessions into a `SessionStats.Info`-shaped report.
 * Turn totals come from the shared per-turn accounting. Steps, models and
 * activity come only from per-call evidence. Tokens that a turn reported but
 * no recorded call explains appear under `evidence.unattributed`.
 */
export function codeUsageStats(
  sessions: readonly { readonly session: string; readonly stored: string | null }[],
  query: CodeStatsQuery,
  now = Date.now(),
) {
  const to = query.to ?? now;
  const day = dayFormatter(query.timezone);
  const totals = zero();
  const unattributed = zero();
  const generated = zero();
  let generateRecords = 0;
  const models = new Map<string, { providerID: string; id: string; steps: number; totals: Totals }>();
  const tools = new Map<string, {
    calls: number;
    results: number;
    blocked: number;
    errors: number;
    durationsMs: number[];
  }>();
  const activity = new Map<string, number>();
  let earliest: number | undefined;
  let sessionCount = 0;
  let prompts = 0;
  let steps = 0;
  let legacyTurns = 0;
  let costReportedSteps = 0;
  let costEstimatedSteps = 0;
  let firstCatalogObservation: string | undefined;
  let latestCatalogObservation: string | undefined;
  const observeCatalogPrice = (call: ModelCallUsage) => {
    const at = call.costEstimateAsOf;
    if (!at) return;
    if (!firstCatalogObservation || at < firstCatalogObservation) firstCatalogObservation = at;
    if (!latestCatalogObservation || at > latestCatalogObservation) latestCatalogObservation = at;
  };
  let cacheReportedSteps = 0;
  let cacheWriteReportedSteps = 0;

  for (const { stored } of sessions) {
    let counted = false;
    for (const record of parseCodeUsage(stored)) {
      if (record.kind === "compaction") continue;
      if ((query.from !== undefined && record.at < query.from) || record.at >= to) continue;
      earliest = Math.min(earliest ?? record.at, record.at);
      totals.input += record.totals.input;
      totals.output += record.totals.output;
      totals.reasoning += record.totals.reasoning;
      totals.cacheRead += record.totals.cacheRead;
      totals.cacheWrite += record.totals.cacheWrite;
      totals.cost += record.totals.cost;
      addEstimatedCost(totals, record.totals.estimatedCostUsd);
      if (record.kind === "generate") {
        // Transient generation: token and cost evidence, not a prompt or step.
        generateRecords++;
        generated.input += record.totals.input;
        generated.output += record.totals.output;
        generated.reasoning += record.totals.reasoning;
        generated.cacheRead += record.totals.cacheRead;
        generated.cacheWrite += record.totals.cacheWrite;
        generated.cost += record.totals.cost;
        addEstimatedCost(generated, record.totals.estimatedCostUsd);
        for (const call of record.calls) observeCatalogPrice(call);
        continue;
      }
      counted = true;
      prompts++;
      const date = day(record.at);
      activity.set(date, activity.get(date) ?? 0);
      if (!record.calls) {
        legacyTurns++;
        unattributed.input += record.totals.input;
        unattributed.output += record.totals.output;
        unattributed.reasoning += record.totals.reasoning;
        unattributed.cacheRead += record.totals.cacheRead;
        unattributed.cacheWrite += record.totals.cacheWrite;
        unattributed.cost += record.totals.cost;
        addEstimatedCost(unattributed, record.totals.estimatedCostUsd);
        continue;
      }
      const explained = zero();
      for (const call of record.calls) {
        steps++;
        addCall(explained, call);
        if (call.reportedCostUsd !== undefined) costReportedSteps++;
        else if (call.estimatedCostUsd !== undefined) {
          costEstimatedSteps++;
          observeCatalogPrice(call);
        }
        if (call.cachedInputTokens !== undefined) cacheReportedSteps++;
        if (call.cacheWriteInputTokens !== undefined) cacheWriteReportedSteps++;
        const callDate = day(Date.parse(call.at));
        activity.set(callDate, (activity.get(callDate) ?? 0) + 1);
        const id = call.model ?? "unknown";
        const key = call.provider + "\0" + id;
        const model = models.get(key) ??
          { providerID: call.provider, id, steps: 0, totals: zero() };
        model.steps++;
        addCall(model.totals, call);
        models.set(key, model);
      }
      unattributed.input += Math.max(0, record.totals.input - explained.input);
      unattributed.output += Math.max(0, record.totals.output - explained.output);
      unattributed.reasoning += Math.max(0, record.totals.reasoning - explained.reasoning);
      unattributed.cacheRead += Math.max(0, record.totals.cacheRead - explained.cacheRead);
      unattributed.cacheWrite += Math.max(0, record.totals.cacheWrite - explained.cacheWrite);
      unattributed.cost += Math.max(0, record.totals.cost - explained.cost);
      const unexplainedEstimate = (record.totals.estimatedCostUsd ?? 0) -
        (explained.estimatedCostUsd ?? 0);
      if (unexplainedEstimate > 0) addEstimatedCost(unattributed, unexplainedEstimate);
      for (const tool of query.tools === "none" ? [] : record.tools ?? []) {
        const tally = tools.get(tool.name) ?? {
          calls: 0, results: 0, blocked: 0, errors: 0, durationsMs: [],
        };
        tally.calls += tool.calls;
        tally.results += tool.results;
        tally.blocked += tool.blocked;
        tally.errors += tool.errors ?? 0;
        if (query.tools === "detail" && tool.durationsMs) {
          tally.durationsMs.push(...tool.durationsMs);
        }
        tools.set(tool.name, tally);
      }
    }
    if (counted) sessionCount++;
  }

  const usage = [...tools].map(([name, tally]) => {
    const durationP50 = query.tools === "detail" ? durationMedian(tally.durationsMs) : undefined;
    return {
      name,
      calls: tally.calls,
      succeeded: tally.results - tally.blocked - tally.errors,
      failed: tally.blocked + tally.errors,
      unfinished: Math.max(0, tally.calls - tally.results),
      ...(durationP50 !== undefined && { durationP50 }),
    };
  }).sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name));
  const toolTotals = usage.reduce((sum, tool) => ({
    calls: sum.calls + tool.calls,
    succeeded: sum.succeeded + tool.succeeded,
    failed: sum.failed + tool.failed,
    unfinished: sum.unfinished + tool.unfinished,
  }), { calls: 0, succeeded: 0, failed: 0, unfinished: 0 });

  const days = [...activity.keys()].sort();
  let streak = 0;
  if (days.length) {
    let cursor = day(Math.max(to - 1, 0));
    if (!activity.has(cursor)) cursor = previousDay(cursor);
    while (activity.has(cursor)) {
      streak++;
      cursor = previousDay(cursor);
    }
  }

  return {
    range: { from: query.from ?? earliest ?? to, to },
    sessions: sessionCount,
    subagents: 0,
    prompts,
    steps,
    tokens: tokenInfo(totals),
    cost: totals.cost,
    ...estimateEvidence(totals),
    tools: query.tools === "none"
      ? { mode: "none" as const }
      : query.tools === "summary"
      ? { mode: "summary" as const, totals: toolTotals }
      : { mode: "detail" as const, totals: toolTotals, usage },
    activeDays: days.length,
    streak,
    activity: days.map((date) => ({ date, steps: activity.get(date)! })),
    models: [...models.values()]
      .sort((left, right) => right.steps - left.steps)
      .map((model) => ({
        model: { providerID: model.providerID, id: model.id },
        steps: model.steps,
        tokens: tokenInfo(model.totals),
        cost: model.totals.cost,
        ...estimateEvidence(model.totals),
      })),
    evidence: {
      turnsWithCallEvidence: prompts - legacyTurns,
      legacyTurns,
      costReportedSteps,
      costEstimatedSteps,
      costUnpricedSteps: steps - costReportedSteps - costEstimatedSteps,
      ...(firstCatalogObservation && { costEstimateFrom: firstCatalogObservation }),
      ...(latestCatalogObservation && { costEstimateAsOf: latestCatalogObservation }),
      cacheReadReportedSteps: cacheReportedSteps,
      cacheWriteReportedSteps,
      unattributed: {
        tokens: tokenInfo(unattributed), cost: unattributed.cost, ...estimateEvidence(unattributed),
      },
      generate: {
        records: generateRecords,
        tokens: tokenInfo(generated),
        cost: generated.cost,
        ...estimateEvidence(generated),
      },
    },
    unavailable: [...codeStatsUnavailable],
  };
}

// ─── Context usage ──────────────────────────────────────────────────────────

/** Metrics this implementation cannot report from its evidence. */
export const codeContextUnavailable = [
  "Per-item top lists for each bucket are not recorded; topItems only validates the request.",
  "includeText: prompt and tool text is never included.",
  "The messages bucket is derived as provider input minus local system and tool estimates.",
  "Reverts, redos and resumes after the latest step are not reflected until the next turn.",
  "Routes that report prompt tokens without cache reads or writes can undercount occupancy.",
] as const;

/**
 * Build a `session.contextUsage` report for the active epoch, meaning the
 * turns after the latest recorded compaction. Occupancy is input plus output
 * of a step. As upstream, the delta is prompt-only: the first step of the
 * epoch reports its prompt, and later steps report the change in prompt
 * from the previous step.
 */
export function codeContextUsage(
  session: string,
  stored: string | null,
  _query: CodeContextQuery,
) {
  const records = parseCodeUsage(stored);
  const compactionIndex = records.findLastIndex((record) =>
    record.kind === "compaction"
  );
  const epoch = records.slice(compactionIndex + 1).filter((record) =>
    record.kind === "turn"
  ) as Extract<ParsedRecord, { kind: "turn" }>[];
  const legacyTurns = epoch.filter((record) => !record.calls).length;
  const calls = epoch.flatMap((record) => record.calls ?? []);
  // Upstream: delta = first ? prompt : prompt - previous prompt. Output is
  // excluded, and the baseline restarts with each compaction epoch.
  let previousPrompt: number | undefined;
  const allSteps = calls.map((call, index) => {
    const occupancy = call.inputTokens + call.outputTokens;
    const prompt = call.inputTokens;
    const step = {
      step: index + 1,
      at: call.at,
      model: { providerID: call.provider, id: call.model ?? "unknown" },
      input: call.inputTokens,
      output: call.outputTokens,
      ...(call.cachedInputTokens !== undefined &&
        { cacheRead: call.cachedInputTokens }),
      ...(call.cacheWriteInputTokens !== undefined && { cacheWrite: call.cacheWriteInputTokens }),
      occupancy,
      delta: previousPrompt === undefined ? prompt : prompt - previousPrompt,
      ...(call.contextWindow !== undefined && {
        contextWindow: call.contextWindow,
        ratio: occupancy / call.contextWindow,
      }),
    };
    previousPrompt = prompt;
    return step;
  });
  const latestTurn = epoch.at(-1);
  // The latest step is current only when the newest turn recorded call evidence.
  const latest = latestTurn?.calls?.length ? calls.at(-1) : undefined;
  const occupancy = latest && latest.inputTokens + latest.outputTokens;
  const system = latest?.systemTokensEstimate;
  const toolSchemas = latest?.toolSchemaTokensEstimate;
  return {
    session,
    epoch: {
      ...(compactionIndex >= 0 &&
        { since: new Date(records[compactionIndex].at).toISOString() }),
      ...(records.length >= codeUsageRetention && { retainedOnly: true }),
      turns: epoch.length,
      legacyTurns,
    },
    ...(latest && occupancy !== undefined && {
      current: {
        at: latest.at,
        model: { providerID: latest.provider, id: latest.model ?? "unknown" },
        occupancy,
        ...(latest.contextWindow !== undefined && {
          contextWindow: latest.contextWindow,
          remaining: Math.max(0, latest.contextWindow - occupancy),
          ratio: occupancy / latest.contextWindow,
        }),
        buckets: {
          ...(system !== undefined && { system }),
          ...(toolSchemas !== undefined && {
            tools: toolSchemas,
            toolsOffered: latest.toolsOffered ?? 0,
          }),
          ...(system !== undefined && toolSchemas !== undefined && {
            messages: Math.max(0, latest.inputTokens - system - toolSchemas),
          }),
          output: latest.outputTokens,
        },
      },
    }),
    steps: allSteps.slice(-maxContextSteps),
    stepsOmitted: Math.max(0, allSteps.length - maxContextSteps),
    unavailable: [
      ...(latest ? [] : [
        latestTurn
          ? "current: the latest turn was saved before per-call evidence existed."
          : "current: no completed turn is recorded since the latest compaction.",
      ]),
      ...codeContextUnavailable,
    ],
  };
}
