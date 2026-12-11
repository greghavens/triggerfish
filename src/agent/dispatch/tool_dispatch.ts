/**
 * Tool call dispatch pipeline.
 *
 * Orchestrates plan mode tool blocking, security context evaluation,
 * taint escalation, policy hook enforcement, and batched execution
 * of tool calls during agent iterations.
 *
 * @module
 */

import {
  SOURCE_READ_REQUIRED,
  SOURCE_RECOVERY_UNAVAILABLE,
} from "./source_bound_turn.ts";
import { isDeepStrictEqual } from "node:util";
import type { ToolDefinition } from "../../core/types/tool.ts";
import type { WorkerBoundary } from "../../core/types/orchestrator.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
  type Result,
} from "../../core/types/classification.ts";
import type { SessionState } from "../../core/types/session.ts";
import type {
  RecoveryToolPersistence,
  ToolDispatchOutcome,
} from "../../core/types/orchestrator.ts";
import type { ParsedToolCall } from "../orchestrator/orchestrator_types.ts";
import type { OrchestratorState } from "../orchestrator/orchestrator.ts";
import {
  createSessionToolRegistry,
  planToolNames,
  prepareConfiguredToolCall,
  toolIsAvailable,
} from "./session_tools.ts";
export { prepareConfiguredToolCall } from "./session_tools.ts";
import { capToolResponse } from "./response_cap.ts";
import {
  determineSourceType,
  recordToolCallLineageAndPersist,
} from "./tool_lineage.ts";
import { resolveActiveToolList } from "../loop/loop_types.ts";
import { BUMPER_BLOCK_MESSAGE } from "../../core/session/bumpers.ts";
import { evaluatePreOutputHook } from "./response_handling.ts";

/**
 * Canned response emitted to the user when bumpers block a tool call.
 *
 * The turn is force-ended: the LLM is not called again within the blocked
 * turn, so it cannot silently retry with a different tool. This message is
 * delivered as the turn's final response (emitted, added to history and
 * persisted). On a runtime that keeps its history, the next turn sees the
 * blocked call's BUMPER_BLOCK_MESSAGE result followed by this message.
 */
export const BUMPERS_BLOCK_USER_RESPONSE =
  "That action was blocked by **bumpers** — it would access resources " +
  "above your current session classification level.\n\n" +
  "Run `/bumpers` to disable bumpers and allow taint escalation, " +
  "then try again.";

// Re-export for consumers that import from this file
export { determineSourceType, recordToolCallLineageAndPersist };

/** Result of formatting a single tool call execution. */
interface FormattedToolCallResult {
  readonly acceptDelivery?: () => boolean;
  readonly reauthorize?: () => Promise<boolean>;
  readonly blocked?: boolean;
  readonly text: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly bumpersBlocked: boolean;
}

/**
 * Build a short, model-actionable error response for a tool call whose
 * arguments were not valid JSON. Returned in place of invoking the tool so
 * the model can correct the JSON on its next turn instead of silently
 * receiving the result of a call with empty args.
 */
function buildMalformedArgsResponse(call: ParsedToolCall): string {
  const rawPreview = call.rawArgs && call.rawArgs.length > 0
    ? call.rawArgs.length > 200
      ? call.rawArgs.slice(0, 200) + "…"
      : call.rawArgs
    : "(empty)";
  return `Error: tool call for "${call.name}" had malformed JSON arguments — ${call.argsParseError}. Received: ${rawPreview}. Retry the call with a valid JSON object as the arguments field.`;
}

/** Tool event content is an outbound frame independent of the model projection. */
async function authorizeToolEvent(
  state: OrchestratorState,
  session: SessionState,
  targetClassification: ClassificationLevel,
  content: string,
): Promise<boolean> {
  try {
    const taint = state.config.getSessionTaint?.() ?? session.taint;
    return canFlowTo(taint, targetClassification) &&
      (await evaluatePreOutputHook(
        { ...state.config, isOwnerSession: undefined },
        session,
        content,
        targetClassification,
        true,
      )).ok;
  } catch {
    return false;
  }
}

async function emitToolResult(
  state: OrchestratorState,
  session: SessionState,
  targetClassification: ClassificationLevel,
  name: string,
  result: string,
  blocked: boolean,
  configurationIsCurrent?: () => boolean,
  reauthorize?: () => Promise<boolean>,
  failed = false,
  elapsedMs?: number,
) {
  const allowed = await authorizeToolEvent(
    state,
    session,
    targetClassification,
    result,
  ) && (!reauthorize || await reauthorize()) &&
    (configurationIsCurrent?.() ?? true);
  state.emit({
    type: "tool_result",
    name,
    result: allowed ? result : "Tool result withheld by the output policy.",
    blocked: blocked || !allowed,
    ...(allowed && !blocked && failed && { failed: true as const }),
    ...(allowed && !blocked && elapsedMs !== undefined && { elapsedMs }),
  });
}

/** Execute a single tool call with event emission and format the result. */
async function executeAndFormatToolCall(
  call: ParsedToolCall,
  orchestratorState: OrchestratorState,
  session: SessionState,
  sessionKey: string,
  targetClassification: ClassificationLevel,
  persistence?: RecoveryToolPersistence,
  signal?: AbortSignal,
  trace?: (entry: ToolDispatchOutcome) => void,
  offeredTools?: readonly ToolDefinition[],
  workerBoundary?: WorkerBoundary,
  deferredDiscovery?: boolean,
): Promise<FormattedToolCallResult> {
  if (call.presentationDenied) {
    return {
      text: "Error: Tool action is unavailable in this role.",
      toolName: call.name,
      ...(call.id ? { toolCallId: call.id } : {}),
      blocked: true,
      bumpersBlocked: false,
    };
  }
  call = prepareConfiguredToolCall(orchestratorState.config, call);
  const configured = call.configurationIsCurrent;
  // Retain discovery's original identity even if a live definition is refreshed in place.
  const originallyOffered = structuredClone(
    offeredTools?.find((tool) => tool.name === call.name),
  );
  let verifyCachedApproval: ((ruleId: string) => Promise<boolean>) | undefined;
  let resultIsCurrent: (() => boolean) | undefined;
  let reauthorizeSources: (() => Promise<boolean>) | undefined;
  const current = () =>
    (!offeredTools ||
      toolIsAvailable(
        call.name,
        originallyOffered ? [originallyOffered] : [],
        resolveActiveToolList(orchestratorState),
      )) &&
    (configured?.() ?? true) && (resultIsCurrent?.() ?? true);
  function traceOutcome(
    outcome: ToolDispatchOutcome["outcome"],
    payload?: () => ToolDispatchOutcome["approvedPayload"],
  ) {
    if (!trace) return;
    const config = orchestratorState.config;
    const registered = config.tools?.some(({ name }) => name === call.name) ||
      call.name === "read_more" ||
      (orchestratorState.planManager && planToolNames.has(call.name));
    try {
      let classification = config.getSessionTaint?.() ?? session.taint;
      if (registered) {
        const floor = config.toolFloorRegistry?.getFloor(call.name);
        if (floor) classification = maxClassification(classification, floor);
        for (
          const levels of [
            config.toolClassifications,
            config.integrationClassifications,
          ]
        ) {
          for (const [prefix, level] of levels ?? []) {
            if (call.name.startsWith(prefix)) {
              classification = maxClassification(classification, level);
            }
          }
        }
      }
      const approvedPayload = registered ? payload?.() : undefined;
      trace({
        ...(approvedPayload && { approvedPayload }),
        tool: registered ? call.name : "unregistered_tool",
        classification,
        outcome,
      });
    } catch {
      // Trace storage must not change or replay a completed tool call.
    }
  }
  const offered = persistence
    ? {
      name: call.name,
      ...(call.id !== undefined && { id: call.id }),
      args: structuredClone(call.args),
      ...(call.argsParseError && { malformed: true as const }),
    }
    : call;
  const safeArgs = persistence ? persistence.projectCall(offered) : call.args;
  const prior = orchestratorState.sourceBoundTurn;
  const outboundArgs =
    !prior?.active && safeArgs && Object.keys(safeArgs).length &&
      await authorizeToolEvent(
        orchestratorState,
        session,
        targetClassification,
        JSON.stringify(safeArgs),
      ) && (!prior?.active || await prior.authorize())
      ? safeArgs
      : {};
  let browserRecipient: object | undefined;
  const tool = createSessionToolRegistry({
    callId: call.id,
    configurationIsCurrent: configured,
    orchestratorState,
    session,
    sessionKey,
    signal,
    workerBoundary,
    offeredTools,
    deferredDiscovery,
    projectedAuditArgs: persistence ? safeArgs ?? {} : undefined,
    beforeAuthorizedDispatch: persistence?.beforeAuthorizedDispatch &&
      ((ruleId) => persistence.beforeAuthorizedDispatch!(offered, ruleId)),
    configuredCurrent: current,
    bindBrowserCacheRecipient(scope) {
      browserRecipient = scope;
    },
    bindCachedApproval(verify) {
      verifyCachedApproval = verify;
    },
    bindResultAuthority(verify, reauthorize) {
      resultIsCurrent = verify;
      reauthorizeSources = reauthorize;
    },
  }).get(call.name);
  const eventName = tool ? call.name : "unregistered_tool";
  if (!signal?.aborted) {
    orchestratorState.emit({
      type: "tool_call",
      name: eventName,
      args: tool ? outboundArgs : {},
    });
  }
  if (call.argsParseError) {
    traceOutcome("failed");
    const errorText = persistence || prior?.active
      ? "Error: Malformed tool arguments."
      : buildMalformedArgsResponse(call);
    await emitToolResult(
      orchestratorState,
      session,
      targetClassification,
      eventName,
      tool ? errorText : "Error: Tool is unavailable in this role.",
      false,
      undefined,
      undefined,
      true,
    );
    return {
      text: errorText,
      toolName: call.name,
      ...(call.id ? { toolCallId: call.id } : {}),
      bumpersBlocked: false,
    };
  }
  // Each invocation owns its timestamps, even when tool names repeat.
  const started = tool && performance.now();
  const dispatch = tool
    ? await tool.invoke(call.args).catch((error: unknown) => {
      traceOutcome("failed");
      throw error;
    })
    : { resultText: "Error: Tool is unavailable in this role.", blocked: true };
  const elapsedMs = started === undefined || signal?.aborted
    ? undefined
    : Math.round(performance.now() - started);
  const live = orchestratorState.sourceBoundTurn;
  const verify = reauthorizeSources && !dispatch.blocked
    ? async () =>
      current() && await reauthorizeSources!().catch(() => false) && current()
    : undefined;
  const protectedResult = !!verify || live?.active === true;
  // Checkpoint consumers can replay only serializable source receipts.
  const withhold = protectedResult &&
    (live?.recoverable === true || !!persistence);
  if (verify && !withhold) live?.retain(verify);
  const deliver = live?.active ? live.snapshot() : verify;
  const settingsAreCurrent = current?.() ?? true;
  const resultText = settingsAreCurrent
    ? withhold ? SOURCE_RECOVERY_UNAVAILABLE : dispatch.resultText
    : "Error: Tool is unavailable under the current configuration.";
  const blocked = dispatch.blocked || !settingsAreCurrent || withhold;
  const projected = persistence
    ? safeArgs &&
      persistence.projectResult(offered, { text: resultText, blocked })
    : resultText;
  const failed = resultText.startsWith("Error:");
  traceOutcome(
    blocked || projected === undefined
      ? "blocked"
      : failed
      ? "failed"
      : "returned",
    !protectedResult && !blocked && projected !== undefined &&
      !failed
      ? () => persistence?.projectTracePayload?.(offered, projected)
      : undefined,
  );
  const visibleText = projected ?? "Tool result withheld by the output policy.";
  const cappedText = (blocked || call.name === "read_more")
    ? visibleText
    : capToolResponse(
      call.name,
      visibleText,
      orchestratorState.responseCache,
      orchestratorState.config.maxToolResponseChars,
      {
        sessionKey,
        ...(browserRecipient && { browserRecipient }),
        classification: orchestratorState.config.getSessionTaint?.() ??
          session.taint,
        call: { name: call.name, args: structuredClone(call.args) },
        acceptsApproval: async (source, rule) =>
          !!verifyCachedApproval && source.name === call.name &&
          isDeepStrictEqual(source.args, call.args) &&
          await verifyCachedApproval(rule),
        isCurrent: current,
        reauthorizeSources: deliver,
      },
    );
  const bumpersBlocked = blocked && resultText === BUMPER_BLOCK_MESSAGE;
  await emitToolResult(
    orchestratorState,
    session,
    targetClassification,
    eventName,
    cappedText,
    blocked || projected === undefined,
    current,
    deliver,
    failed,
    elapsedMs,
  );

  if (current() && safeArgs && projected !== undefined) {
    await recordToolCallLineageAndPersist(
      protectedResult
        ? { ...call, args: {} }
        : persistence
        ? { ...call, args: safeArgs }
        : call,
      protectedResult ? SOURCE_READ_REQUIRED : projected,
      blocked,
      orchestratorState.config,
      session,
      sessionKey,
    );
  }

  const deliveryIsCurrent = current() && (!deliver || await deliver());
  return {
    ...(deliveryIsCurrent && !protectedResult && projected !== undefined &&
      "acceptDelivery" in dispatch && dispatch.acceptDelivery && {
      acceptDelivery: () => current() && dispatch.acceptDelivery?.(cappedText) === true,
    }),
    ...(deliveryIsCurrent && !withhold && deliver && { reauthorize: deliver }),
    text: deliveryIsCurrent
      ? cappedText
      : "Error: Tool is unavailable under the current configuration.",
    ...((blocked || !deliveryIsCurrent) && { blocked: true }),
    toolName: call.name,
    ...(call.id ? { toolCallId: call.id } : {}),
    bumpersBlocked,
  };
}

/** A single tool result, ready to be appended to history. */
export interface ToolCallResult {
  /** Acknowledge the result once it has entered model history. */
  readonly acceptDelivery?: () => boolean;
  readonly reauthorize?: () => Promise<boolean>;
  readonly blocked?: boolean;
  /** The tool name (used for human-readable framing when no ID exists). */
  readonly toolName: string;
  /** OpenAI tool_call_id. Undefined when the provider didn't emit IDs. */
  readonly toolCallId?: string;
  /** Capped result content. */
  readonly content: string;
}

/** Result of processing a batch of tool calls. */
export interface ToolCallBatchResult {
  readonly results: readonly ToolCallResult[];
  readonly bumpersBlocked: boolean;
  /** Name of the call bumpers blocked, when `bumpersBlocked` is true. */
  readonly bumpersBlockedTool?: string;
}

/** Result recorded for a call that never ran because bumpers ended its batch. */
export const BUMPERS_SKIPPED_TOOL_RESULT =
  "Skipped because bumpers blocked an earlier tool call in this batch.";

/**
 * Pair the calls a bumpers block left unrun with a skipped result, so every
 * tool_call_id in the batch keeps a matching tool message in history.
 */
function skipCallsAfterBumpersBlock(
  remaining: readonly ParsedToolCall[],
): ToolCallResult[] {
  return remaining.map((call) => ({
    toolName: call.name,
    ...(call.id ? { toolCallId: call.id } : {}),
    content: BUMPERS_SKIPPED_TOOL_RESULT,
  }));
}

/** Process all tool calls for one iteration and return per-call results. */
export async function orchestrateToolCallBatch(
  parsedCalls: readonly ParsedToolCall[],
  orchestratorState: OrchestratorState,
  session: SessionState,
  sessionKey: string,
  targetClassification: ClassificationLevel,
  signal: AbortSignal | undefined,
  persistence?: RecoveryToolPersistence,
  workerBoundary?: WorkerBoundary,
  trace?: (entry: ToolDispatchOutcome) => void,
  offeredTools?: readonly ToolDefinition[],
  modelOffer?: ReadonlySet<string>,
): Promise<Result<ToolCallBatchResult, string>> {
  const results: ToolCallResult[] = [];
  for (const [index, call] of parsedCalls.entries()) {
    if (signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
    if (workerBoundary) {
      try {
        const decision = await workerBoundary("before_tool");
        if (decision.stop || signal?.aborted) {
          return { ok: false, error: "The worker was stopped" };
        }
        if (decision.parentInstructions?.length) {
          results.push({ toolName: call.name, toolCallId: call.id, content: "Skipped because the parent updated the assignment." });
          continue;
        }
      } catch {
        return { ok: false, error: "The worker was stopped" };
      }
    }
    const formatted = await executeAndFormatToolCall(
      call,
      orchestratorState,
      session,
      sessionKey,
      targetClassification,
      persistence,
      signal,
      trace,
      // Nested workflow steps, pagination, and discovery use the full role-filtered
      // snapshot. A direct model invocation must also appear in its native offer.
      modelOffer && !modelOffer.has(call.name) ? [] : offeredTools,
      workerBoundary,
      modelOffer !== undefined,
    );
    if (signal?.aborted) {
      return { ok: false, error: "Operation cancelled by user" };
    }
    results.push({
      toolName: formatted.toolName,
      ...(formatted.toolCallId ? { toolCallId: formatted.toolCallId } : {}),
      content: formatted.text,
      ...(formatted.acceptDelivery && { acceptDelivery: formatted.acceptDelivery }),
      ...(formatted.reauthorize && { reauthorize: formatted.reauthorize }),
      ...(formatted.blocked && { blocked: true }),
    });
    if (formatted.bumpersBlocked) {
      results.push(...skipCallsAfterBumpersBlock(parsedCalls.slice(index + 1)));
      return {
        ok: true,
        value: { results, bumpersBlocked: true, bumpersBlockedTool: call.name },
      };
    }
  }
  return { ok: true, value: { results, bumpersBlocked: false } };
}

/** @deprecated Use orchestrateToolCallBatch instead */
export const processToolCallBatch = orchestrateToolCallBatch;
