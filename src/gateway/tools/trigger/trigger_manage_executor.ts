/**
 * Manage the periodic trigger instructions in TRIGGER.md.
 * @module
 */

import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { TriggerStore } from "../../../scheduler/triggers/store.ts";
import type { MemoryStore } from "../../../tools/memory/store.ts";
import { canFlowTo } from "../../../core/types/classification.ts";
import { TRIGGER_INSTRUCTIONS_MEMORY_KEY } from "../../../core/security/constants.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { editTriggerFile, readTriggerFile } from "./trigger_file.ts";

const log = createLogger("trigger-manage");

/** Context required by the trigger_manage executor. */
export interface TriggerManageContext {
  /** Path to the TRIGGER.md file (for view fallback). */
  readonly triggerMdPath: string;
  /** Trigger config from scheduler. */
  readonly triggerConfig: {
    readonly enabled: boolean;
    readonly intervalMinutes: number;
    readonly classificationCeiling: ClassificationLevel;
    readonly quietHours?: { readonly start: number; readonly end: number };
  };
  /** Trigger store for last-run results. */
  readonly triggerStore?: TriggerStore;
  /** Memory store for reading/writing trigger instructions. */
  readonly memoryStore: MemoryStore;
  /** Agent ID for memory operations. */
  readonly agentId: string;
  readonly getSessionId: () => import("../../../core/types/session.ts").SessionId;
  /** Current session taint getter. */
  readonly getSessionTaint: () => ClassificationLevel;
  /** The exact input from the authenticated owner for this turn. */
  readonly ownerMessage?: string;
  readonly readOnly?: boolean;
}

/** Older versions could store instructions outside TRIGGER.md. */
async function loadMemoryInstructions(
  store: MemoryStore,
  agentId: string,
): Promise<string | null> {
  const record = await store.get({
    key: TRIGGER_INSTRUCTIONS_MEMORY_KEY,
    agentId,
    sessionTaint: "PUBLIC",
  });
  return record?.content.trim() ? record.content : null;
}

async function executeView(ctx: TriggerManageContext): Promise<string> {
  const instructions = readTriggerFile(ctx.triggerMdPath);
  const legacyOverride = (await loadMemoryInstructions(
    ctx.memoryStore,
    ctx.agentId,
  ));
  return JSON.stringify({
    source: legacyOverride ? "memory" : instructions?.trim() ? "file" : "none",
    instructions: legacyOverride ?? (instructions?.trim() ? instructions : null),
    legacyOverride: legacyOverride !== null,
  });
}

/** Handle the status action. */
async function executeStatus(ctx: TriggerManageContext): Promise<string> {
  const lastResult = ctx.triggerStore
    ? await ctx.triggerStore.getLast("trigger")
    : null;
  const hasMemoryOverride =
    (await loadMemoryInstructions(ctx.memoryStore, ctx.agentId)) !== null;
  const hasFileInstructions = !!readTriggerFile(ctx.triggerMdPath)?.trim();
  const visibleResult = lastResult &&
    canFlowTo(lastResult.classification, ctx.getSessionTaint());

  return JSON.stringify({
    enabled: ctx.triggerConfig.enabled,
    intervalMinutes: ctx.triggerConfig.intervalMinutes,
    quietHours: ctx.triggerConfig.quietHours,
    classificationCeiling: ctx.triggerConfig.classificationCeiling,
    fileConfigured: hasFileInstructions,
    instructionSource: hasMemoryOverride
      ? "memory"
      : hasFileInstructions
      ? "file"
      : "none",
    lastRun: lastResult
      ? {
        firedAt: lastResult.firedAt,
        classification: lastResult.classification,
        ...(visibleResult && {
          messagePreview: lastResult.message.length > 200
            ? lastResult.message.slice(0, 200) + "..."
            : lastResult.message,
        }),
      }
      : null,
  });
}

/** A named chat may copy instructions explicitly supplied by the operator. */
function requestedOwnerEntry(
  message: string | undefined,
  instructions: string,
): boolean {
  if (!message) return false;
  const request = message.match(
    /^(?:(?:please|can you|could you)\s+)*(?:add|create)\s+(?:(?:a|the|this|new)\s+)*trigger\b[ \t]*(?::|\bthat\b|\bto\b)[ \t]*([\s\S]+)$/i,
  );
  return request?.[1].trim() === instructions;
}

async function executeEdit(
  ctx: TriggerManageContext,
  action: "create" | "remove" | "update",
  input: Record<string, unknown>,
): Promise<string> {
  const instructions = input.instructions;
  if (typeof instructions !== "string" || instructions.trim().length === 0) {
    return "Error: Supply the trigger instructions. For removal, use view and copy the exact entry.";
  }
  const sessionTaint = ctx.getSessionTaint();
  if (
    action !== "remove" && !canFlowTo(sessionTaint, "PUBLIC") &&
    !(sessionTaint === "INTERNAL" && action === "create" &&
      requestedOwnerEntry(ctx.ownerMessage, instructions.trim()))
  ) {
    return "Error: Trigger instructions are PUBLIC. In a named chat, ask to add a trigger and supply its exact wording in the same message. Use the PUBLIC Owner chat for a full rewrite.";
  }
  const legacyOverride = await loadMemoryInstructions(
    ctx.memoryStore,
    ctx.agentId,
  );
  const result = editTriggerFile(
    ctx.triggerMdPath,
    action,
    instructions.trim(),
    legacyOverride ?? undefined,
  );
  if (legacyOverride && !result.startsWith("Error:")) {
    const removed = await ctx.memoryStore.delete({ key: TRIGGER_INSTRUCTIONS_MEMORY_KEY, agentId: ctx.agentId, sessionTaint: "PUBLIC", sourceSessionId: ctx.getSessionId() });
    if (!removed.ok) return "Error: TRIGGER.md was saved, but the legacy instructions are still active.";
  }
  return result;
}

/** Create the trigger management executor. */
export function createTriggerManageExecutor(
  ctx: TriggerManageContext,
): (name: string, input: Record<string, unknown>) => Promise<string | null> {
  return async (name, input) => {
    if (name !== "trigger_manage") return null;
    try {
      switch (input.action) {
        case "view":
          return await executeView(ctx);
        case "status":
          return await executeStatus(ctx);
        case "create":
        case "remove":
        case "update":
          if (ctx.readOnly) return "Error: Trigger instructions are read-only in a jailed chat.";
          return await executeEdit(ctx, input.action, input);
        default:
          return "Error: Choose view, status, create, remove, or update.";
      }
    } catch (error) {
      log.warn("Trigger instructions could not be accessed", {
        operation: "triggerManage",
        err: error,
      });
      return "Error: Could not complete the requested operation on TRIGGER.md.";
    }
  };
}
