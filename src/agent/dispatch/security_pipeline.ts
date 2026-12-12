/**
 * Security pipeline for tool calls — plan mode, taint escalation, policy hooks, bumpers.
 *
 * Contains the security enforcement stages that each tool call passes through
 * before execution: plan mode blocking, owner/trigger taint pre-escalation,
 * integration write-down checks, bumper classification checks, and PRE_TOOL_CALL
 * hook evaluation.
 *
 * @module
 */

import { sentinelIncidentRecommendationToolName } from "../../core/sentinel_incident_review_intent.ts";
import { sentinelPlannerFindingToolName } from "../../core/sentinel_finding_review_intent.ts";
import { sentinelScopeRuleToolName } from "../../core/sentinel_scope_rule_intent.ts";
import { exactToolApprovalRun } from "../../core/tool_approval_service.ts";
import { isTerminalTool } from "../../core/terminal_tool.ts";
import { captureOwnerSocket } from "../../core/owner_socket.ts";
import {
  customToolManageName,
  isCustomToolName,
  parseCustomToolMutation,
} from "../../core/custom_tool_intent.ts";
import { parseMcpLifecycleIntent } from "../../core/mcp_lifecycle_intent.ts";
import { chatGoalMutation } from "../../core/chat_goal_intent.ts";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "@std/path";
import { workspaceSearchError } from "./workspace_search.ts";
import { computeContentHash } from "../../core/session/lineage_serde.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../../core/types/classification.ts";
import type { SessionState } from "../../core/types/session.ts";
import { sleepTool } from "./sleep_tool.ts";
import type { ToolExecutionContext } from "../../core/types/tool.ts";
import type {
  HistoryEntry,
  ProcessMessageOptions,
  RecoveryToolCall,
  RecoveryToolPersistence,
} from "../../core/types/orchestrator.ts";
import { createPlanToolExecutor } from "../plan/plan.ts";
import type { PlanManager } from "../plan/plan.ts";
import type {
  OrchestratorConfig,
  ParsedToolCall,
  ToolExecutor,
} from "../orchestrator/orchestrator_types.ts";
import { ProtectedToolExecutionError } from "./access_control.ts";
import { assembleSecurityContext } from "./security_context.ts";
import { renderPolicyBlockExplanation } from "./policy_block_explanation.ts";
import type { SecurityContext } from "./security_context.ts";
import { escalateToolPrefixTaint } from "./access_control.ts";
import { createLogger } from "../../core/logger/mod.ts";
import { parseNativeToolCalls } from "./tool_format.ts";
import { isCodingCliAgent } from "../../core/coding_cli_selection.ts";

const log = createLogger("tool-dispatch");

/** Check plan mode blocking and execute plan tools. */
export async function invokePlanModeToolCall(
  planManager: PlanManager,
  sessionKey: string,
  call: ParsedToolCall,
): Promise<{ resultText: string | undefined; blocked: boolean }> {
  if (planManager.isToolBlocked(sessionKey, call.name, call.args)) {
    return {
      resultText: `Tool "${call.name}" is blocked in plan mode. ` +
        `Use plan_manage(action: "exit") to present your implementation plan first.`,
      blocked: true,
    };
  }
  const planExecutor = createPlanToolExecutor(planManager, sessionKey);
  const planResult = await planExecutor(call.name, call.args);
  if (planResult !== null) {
    return { resultText: planResult, blocked: false };
  }
  return { resultText: undefined, blocked: false };
}

/** Pre-escalate taint for owner/trigger resource access. */
export function preEscalateOwnerTriggerTaint(
  secCtx: SecurityContext,
  config: OrchestratorConfig,
  call: ParsedToolCall,
): void {
  if (
    secCtx.resourceClassification === null ||
    (!secCtx.isOwner && !secCtx.isTrigger) ||
    !config.escalateTaint
  ) {
    log.debug("Resource-based taint escalation skipped", {
      operation: "preEscalateOwnerTriggerTaint",
      toolName: call.name,
      resourceClassification: secCtx.resourceClassification,
      isOwner: secCtx.isOwner,
      isTrigger: secCtx.isTrigger,
    });
    return;
  }
  log.warn("Resource-based taint escalation firing", {
    operation: "preEscalateOwnerTriggerTaint",
    toolName: call.name,
    resourceClassification: secCtx.resourceClassification,
  });
  config.escalateTaint(
    secCtx.resourceClassification,
    `${call.name}: ${secCtx.resourceParam}`,
  );
}

/** Check integration write-down (session taint vs integration resource classification). */
export function enforceIntegrationWriteDownPolicy(
  call: ParsedToolCall,
  config: OrchestratorConfig,
): { resultText: string | undefined; blocked: boolean } {
  if (!config.integrationClassifications || !config.getSessionTaint) {
    return { resultText: undefined, blocked: false };
  }
  const sessionTaint = config.getSessionTaint();
  for (const [prefix, level] of config.integrationClassifications) {
    if (call.name.startsWith(prefix)) {
      if (!canFlowTo(sessionTaint, level)) {
        log.warn("Integration write-down blocked", {
          operation: "checkIntegrationWriteDown",
          toolName: call.name,
          sessionTaint,
          integrationClassification: level,
        });
        return {
          resultText:
            `Error: Session taint ${sessionTaint} cannot flow to ${call.name} (classified ${level}). ` +
            `Accessing a lower-classified integration from a higher-tainted session risks data leakage. ` +
            `Use /clear to reset your session context and taint before using ${level}-classified integrations.`,
          blocked: true,
        };
      }
      break;
    }
  }
  return { resultText: undefined, blocked: false };
}

/** Post-hook escalation for non-owner sessions. */
export function escalateNonOwnerResourceTaint(
  secCtx: SecurityContext,
  config: OrchestratorConfig,
  call: ParsedToolCall,
): void {
  if (
    secCtx.resourceClassification === null || secCtx.isOwner ||
    secCtx.isTrigger || !config.escalateTaint
  ) {
    log.debug("Non-owner taint escalation skipped", {
      operation: "escalateNonOwnerResourceTaint",
      toolName: call.name,
      resourceClassification: secCtx.resourceClassification,
      isOwner: secCtx.isOwner,
      isTrigger: secCtx.isTrigger,
    });
    return;
  }
  config.escalateTaint(
    secCtx.resourceClassification,
    `${call.name}: ${secCtx.resourceParam}`,
  );
}

/** Evaluate PRE_TOOL_CALL hook with real-time session taint. */
export async function evaluatePreToolCallHook(
  config: OrchestratorConfig,
  session: SessionState,
  secInput: Record<string, unknown>,
  auditInput?: Record<string, unknown>,
  projectedTaint?: ClassificationLevel,
) {
  const currentTaint = projectedTaint ?? config.getSessionTaint?.() ?? session.taint;
  const hookSession = currentTaint !== session.taint
    ? { ...session, taint: currentTaint }
    : session;
  const toolName = secInput.tool_name ?? secInput.name ?? "unknown";
  log.debug("Evaluating PRE_TOOL_CALL hook", {
    operation: "evaluatePreToolCallHook",
    toolName,
    currentTaint,
  });
  const result = await config.hookRunner.evaluateHook("PRE_TOOL_CALL", {
    session: hookSession,
    input: secInput,
    ...(auditInput && { auditInput }),
  });
  if (!result.allowed) {
    log.warn("PRE_TOOL_CALL hook denied tool call", {
      operation: "evaluatePreToolCallHook",
      toolName,
      currentTaint,
      ruleId: result.ruleId,
      ...(!auditInput && { message: result.message }),
    });
  }
  return { result, currentTaint };
}

/** A directory grant cannot authorize reads of its individually classified files. */
function recursiveSearchExecutor(
  call: ParsedToolCall,
  config: OrchestratorConfig,
  session: SessionState,
  sessionKey: string,
  executor: ToolExecutor,
  signal?: AbortSignal,
): ToolExecutor {
  if (call.name !== "search_files") return executor;
  const workspace = config.getWorkspacePath?.();
  const classifier = config.pathClassifier;
  if (!workspace || !classifier) return executor;
  return (name, input, context) =>
    executor(name, input, {
      ...context,
      classifyRecursiveSearchResponse(level) {
        config.escalateTaint?.(
          level,
          "search_files: authorized workspace results",
        );
      },
      async authorizeRecursiveSearchFile(relativePath: string) {
        const isCurrent = () =>
          !signal?.aborted && config.getWorkspacePath?.() === workspace;
        if (
          !isCurrent() || relativePath.includes("\\") ||
          relativePath.split("/").some((part) =>
            !part || part === "." || part === ".."
          )
        ) return null;
        const path = resolve(workspace, relativePath);
        const {
          recursive: _recursive,
          limit: _limit,
          offset: _offset,
          ...args
        } = input;
        const exact = { ...call, args: { ...args, path } };
        const { ctx, input: policyInput } = assembleSecurityContext(exact, {
          ...config,
          pathClassifier: {
            classify: classifier.classifyRealPath.bind(classifier),
            classifyRealPath: classifier.classifyRealPath.bind(classifier),
          },
        });
        const level = ctx.resourceClassification;
        if (
          !level || assessBumpersForToolCall(ctx, config, exact) ||
          config.planManager?.isToolBlocked(sessionKey, name, exact.args)
        ) return null;
        const { result } = await evaluatePreToolCallHook(
          config,
          session,
          policyInput,
          toolAuditInput(policyInput, exact, {}),
        );
        if (!isCurrent() || !result.allowed || result.action !== "ALLOW") return null;
        // The executor may wait on many further files before it reports the
        // final response classification. Record this admission first.
        config.recordToolAccess?.(level);
        return { path, classification: level };
      },
    });
}

/** Check if bumpers would block a tool call based on classification. */
export function assessBumpersForToolCall(
  secCtx: SecurityContext,
  config: OrchestratorConfig,
  call: ParsedToolCall,
): string | null {
  if (!config.checkBumpersBlock) return null;

  if (secCtx.resourceClassification !== null) {
    const blocked = config.checkBumpersBlock(secCtx.resourceClassification);
    if (blocked) {
      log.warn("Bumpers blocked tool call via resource classification", {
        operation: "checkBumpersForToolCall",
        toolName: call.name,
        resourceClassification: secCtx.resourceClassification,
      });
      return blocked;
    }
  }

  if (config.toolClassifications) {
    for (const [prefix, level] of config.toolClassifications) {
      if (call.name.startsWith(prefix)) {
        const blocked = config.checkBumpersBlock(level);
        if (blocked) {
          log.warn("Bumpers blocked tool call via prefix classification", {
            operation: "checkBumpersForToolCall",
            toolName: call.name,
            prefix,
            classificationLevel: level,
          });
          return blocked;
        }
        break;
      }
    }
  }

  const floor = config.toolFloorRegistry?.getFloor(call.name) ?? null;
  if (floor !== null) {
    const blocked = config.checkBumpersBlock(floor);
    if (blocked) {
      log.warn("Bumpers blocked tool call via floor registry", {
        operation: "checkBumpersForToolCall",
        toolName: call.name,
        floorClassification: floor,
      });
      return blocked;
    }
  }

  log.debug("Bumpers allowed tool call", {
    operation: "checkBumpersForToolCall",
    toolName: call.name,
  });
  return null;
}

function permitsSleepRole(config: OrchestratorConfig) {
  return (!config.isOwnerSession || config.isOwnerSession() ||
    config.isTriggerSession?.() === true) &&
    config.tools?.some(({ name }) => name === sleepTool.name) === true;
}

/** Execute the tool after policy approval (write-down + escalation + dispatch). */
async function dispatchApprovedToolCall(
  call: ParsedToolCall,
  config: OrchestratorConfig,
  secCtx: SecurityContext,
  toolExecutor: ToolExecutor,
  beforeAuthorizedDispatch?: () => void | Promise<void>,
  signal?: AbortSignal,
  ownerApproval?: Pick<
    ToolExecutionContext,
    "ownerSessionId" | "reauthorizeOwnerApproval" | "toolApprovalRequestId"
  >,
  configuredCurrent?: () => boolean,
): Promise<{ resultText: string; blocked: boolean; handlerThrew?: true }> {
  const writeDown = enforceIntegrationWriteDownPolicy(call, config);
  if (writeDown.resultText !== undefined) {
    return { resultText: writeDown.resultText, blocked: writeDown.blocked };
  }
  escalateNonOwnerResourceTaint(secCtx, config, call);
  const taint = config.getSessionTaint?.();
  const capture = call.name === "web_fetch" &&
    config.isOwnerSession?.() === true &&
    secCtx.isOwner && !secCtx.isTrigger && taint !== undefined &&
    canFlowTo(taint, "INTERNAL") &&
    (secCtx.resourceClassification === null ||
      canFlowTo(secCtx.resourceClassification, "INTERNAL"));
  const sleeping = call.name === sleepTool.name;
  if (
    sleeping && !permitsSleepRole(config)
  ) {
    return {
      resultText: "Error: Sleep is unavailable in this role.",
      blocked: true,
    };
  }
  if (configuredCurrent && !configuredCurrent()) {
    return {
      resultText: "Error: Tool configuration changed or disallows this role.",
      blocked: true,
    };
  }
  if (beforeAuthorizedDispatch) await beforeAuthorizedDispatch();
  if (configuredCurrent && !configuredCurrent()) {
    return {
      resultText: "Error: Tool configuration changed or disallows this role.",
      blocked: true,
    };
  }
  const ownerAdministration = ((call.name === sentinelPlannerFindingToolName ||
    call.name === sentinelScopeRuleToolName ||
    call.name === sentinelIncidentRecommendationToolName) &&
    ownerApproval?.toolApprovalRequestId !== undefined) ||
    (call.name === "subagent" && isCodingCliAgent(call.args.agent) &&
      ownerApproval?.toolApprovalRequestId !== undefined) ||
    call.exactOwnerGrant || call.name === customToolManageName ||
    isTerminalTool(call.name) ||
    (isCustomToolName(call.name) &&
      config.getExtraTools?.().some((tool) =>
        tool.name === call.name && !!tool.bindingRevision
      )) ||
    call.name === "list_skills" || call.name === "inspect_skill_document" ||
    call.name === "list_skill_usage" ||
    call.name === "list_unavailable_skill_requests" ||
    call.name === "list_skill_visibility" ||
    chatGoalMutation(call.name, call.args) ||
    (call.name === "managed_goal_state" &&
      (call.args.action === "cite" || call.args.action === "status")) ||
    (call.name === "goal_report" &&
      (call.args.action === "evidence" || call.args.action === "status" ||
        (!call.args.action && !call.args.criterion))) ||
    call.name === "inspect_skill_draft" || call.name === "approve_skill" ||
    call.name === "withdraw_skill" ||
    call.name === "inspect_skill_creation" || call.name === "create_skill" ||
    call.name === "inspect_skill_revision" ||
    call.name === "stage_skill_revision" ||
    (call.name === "mcp_manage" &&
      (call.args.action === "update" || call.args.action === "tools" ||
        call.args.action === "refresh_tools" ||
        call.args.action === "lifecycle_status" ||
        call.args.action === "creation_status" ||
        parseMcpLifecycleIntent(call.name, call.args)));
  const interactiveOwner = () =>
    !signal?.aborted && config.isOwnerSession?.() === true;
  try {
    const resultText =
      ownerAdministration && secCtx.isOwner && !secCtx.isTrigger &&
        interactiveOwner()
        ? await toolExecutor(call.name, call.args, {
          isCurrentInteractiveOwner: interactiveOwner,
          ...ownerApproval,
        })
        : capture
        ? await toolExecutor(call.name, call.args, {
          allowSentinelCapture: true,
        })
        : call.name === "todo_read" || call.name === "todo_write"
        ? await toolExecutor(call.name, call.args, {
          todoAuthorization: {
            readCeiling: secCtx.nonOwnerCeiling ?? taint ?? "PUBLIC",
          },
        })
        : await toolExecutor(call.name, call.args);
    return { resultText, blocked: false };
  } catch (error) {
    // Exceptions may contain credentials or upstream response bodies. Only this
    // fixed failure may reach POST, approval accounting, traces or the caller.
    return {
      resultText: error instanceof ProtectedToolExecutionError
        ? "Error: The protected tool invocation failed."
        : "Error: Tool execution failed.",
      blocked: false,
      handlerThrew: true,
    };
  }
}

/** Execute a single tool call through the full security pipeline. */
export async function dispatchSecurityEnforcedToolCall(
  call: ParsedToolCall,
  config: OrchestratorConfig,
  session: SessionState,
  toolExecutor: ToolExecutor,
  projectedAuditArgs?: Record<string, unknown>,
  signal?: AbortSignal,
  sessionKey = session.id as string,
  beforeAuthorizedDispatch?: (
    approvedRuleId?: string,
  ) => ReturnType<
    NonNullable<RecoveryToolPersistence["beforeAuthorizedDispatch"]>
  >,
  configuredCurrent?: () => boolean,
  isResultBlocked?: () => boolean,
  persistApprovedResponse?: (
    text: string,
    handlerThrew?: boolean,
  ) => Promise<boolean>,
  approvalTurnSignal?: AbortSignal,
  matchesOwnerGrant?: () => boolean,
  bindCachedApproval?: (verify: (ruleId: string) => Promise<boolean>) => void,
  liveSourceCall?: "read" | "blocked",
  deferResultDelivery = false,
): Promise<{
  resultText: string;
  blocked: boolean;
  acceptDelivery?: (text: string) => boolean;
}> {
  if (configuredCurrent && !configuredCurrent()) {
    return {
      resultText: "Error: Tool is unavailable in this role.",
      blocked: true,
    };
  }
  const workspace = config.getWorkspacePath?.();
  const scopeError = workspace && workspaceSearchError(call, workspace, config.requestedSearchLocations, config.getWorkingDirectory?.());
  if (scopeError) return { resultText: scopeError, blocked: true };
  const { input: secInput, ctx: secCtx } = assembleSecurityContext(
    call,
    config,
  );

  const bumpersBlock = assessBumpersForToolCall(secCtx, config, call);
  if (bumpersBlock !== null) {
    return { resultText: bumpersBlock, blocked: true };
  }

  function checkPreflight() {
    if (liveSourceCall === "blocked") {
      return {
        resultText:
          "Error: The current tool source is unavailable for this action.",
        blocked: true,
      };
    }
    // A shell command may read and return data even though it is classified
    // as a write for outbound-flow checks. Enforce its ceiling before tainting
    // the session, requesting approval, or giving the command to an executor.
    if (call.name === "run_command" && !secCtx.isOwner && secCtx.nonOwnerCeiling &&
      secCtx.resourceClassification && !canFlowTo(secCtx.resourceClassification, secCtx.nonOwnerCeiling)) {
      return {
        resultText: `Error: run_command was denied before execution. Its resource classification ` +
          `(${secCtx.resourceClassification}) exceeds the session ceiling (${secCtx.nonOwnerCeiling}).`,
        blocked: true,
      };
    }
    if (config.planManager?.isToolBlocked(sessionKey, call.name, call.args)) {
      return {
        resultText:
          `Tool "${call.name}" is blocked in plan mode. Use plan_manage(action: "exit") to present your implementation plan first.`,
        blocked: true,
      };
    }
    if (matchesOwnerGrant && !matchesOwnerGrant()) {
      return {
        resultText: "Error: Arguments are outside the operator grant.",
        blocked: true,
      };
    }
  }
  const refused = checkPreflight();
  const resource = secCtx.resourceClassification;
  const ceilingRead = !refused && !matchesOwnerGrant && config.escalateTaint &&
    !secCtx.isOwner && secCtx.isTrigger && secCtx.operationType === "read" &&
    resource !== null && !canFlowTo(resource, secCtx.nonOwnerCeiling ?? "PUBLIC");
  const reviewTaint = ceilingRead ? config.getSessionTaint?.() : undefined;
  // The ceiling hook has always reviewed the prospective resource taint.
  // A denied trigger read can be reviewed at that level without applying it
  // to the live session, since no data from that resource has been received.
  const projectedReadTaint = reviewTaint && resource !== null
    ? maxClassification(reviewTaint, resource)
    : undefined;
  if (!refused && projectedReadTaint === undefined) {
    preEscalateOwnerTriggerTaint(secCtx, config, call);
    if (secCtx.resourceClassification === null) {
      log.debug(
        "Falling back to prefix-based taint escalation — resource classification is null",
        {
          operation: "escalateToolPrefixTaint",
          toolName: call.name,
        },
      );
      escalateToolPrefixTaint(
        call.name,
        config.toolClassifications,
        config.escalateTaint,
        config.toolFloorRegistry,
      );
    }
  }
  const inbox = config.hookRunner.toolApprovalInbox;
  const audit = projectedAuditArgs ??
    (inbox || call.name === "todo_read" || call.name === "todo_write" ||
        call.name === "delegated_goal_report" ||
        call.name === "scheduled_goal_report" ||
        call.name === "background_goal_state"
      ? {}
      : undefined);
  const { result: policyResult, currentTaint } = await evaluatePreToolCallHook(
    config,
    session,
    secInput,
    audit && toolAuditInput(secInput, call, audit),
    projectedReadTaint,
  );

  if (
    (configuredCurrent && !configuredCurrent()) ||
    (config.getSessionTaint?.() ?? session.taint) !==
      (projectedReadTaint === undefined ? currentTaint : reviewTaint)
  ) {
    return {
      resultText: "Error: Tool authority changed during review.",
      blocked: true,
    };
  }

  const refusal = refused ?? checkPreflight();
  if (refusal) return refusal;
  if (projectedReadTaint !== undefined &&
    ((policyResult.allowed && policyResult.action === "ALLOW") ||
      (policyResult.action === "REQUIRE_APPROVAL" && inbox && !liveSourceCall))) {
    preEscalateOwnerTriggerTaint(secCtx, config, call);
    if (configuredCurrent?.() === false || config.getSessionTaint?.() !== currentTaint) {
      return { resultText: "Error: Tool authority changed during review.", blocked: true };
    }
  }
  const codingCliApproval = call.name === "subagent" &&
    isCodingCliAgent(call.args.agent) &&
    currentTaint !== "PUBLIC";
  const preToolResult = codingCliApproval && policyResult.action === "ALLOW" &&
      policyResult.allowed
    ? { ...policyResult, action: "REQUIRE_APPROVAL" as const, ruleId: "coding-cli-context" }
    : policyResult;
  let currentContext = secCtx;
  let approval: {
    requestId: string;
    recordHandlerReturn(): unknown;
    finish(
      outcome: "returned" | "blocked" | "failed",
      resultSha256?: string,
    ): unknown;
  } | undefined;
  let approvedAssignment: string | undefined;
  let scopedApprovalCurrent: ToolExecutionContext["scopedApprovalCurrent"];
  let approvalScope: ReturnType<
    NonNullable<
      NonNullable<OrchestratorConfig["toolApprovalContext"]>["scopeForCall"]
    >
  >;
  let retainedReadBinding: string | undefined;
  let retainedResultSha256: string | undefined;
  // An approval request is durable and would retain model-derived arguments.
  if (liveSourceCall && preToolResult.action === "REQUIRE_APPROVAL") {
    return {
      resultText: "Error: Request this approval in a separate owner turn.",
      blocked: true,
    };
  }
  if (preToolResult.action === "REQUIRE_APPROVAL" && inbox) {
    const ownerSocket = call.exactOwnerGrant || isTerminalTool(call.name) || codingCliApproval
      ? captureOwnerSocket()
      : undefined;
    const ownerRouteChanged = () =>
      !!ownerSocket &&
      (!ownerSocket() || configuredCurrent?.() === false);
    const blocked = {
      resultText: "Tool approval was denied, expired, or no longer applies.",
      blocked: true,
    };
    if (codingCliApproval && !ownerSocket?.()) {
      log.warn("Coding CLI assignment requires a connected owner", {
        operation: "dispatchSecurityEnforcedToolCall",
        agent: call.args.agent,
        classification: currentTaint,
      });
      return {
        resultText: "Approve classified coding CLI assignments from an owner chat in Tidepool.",
        blocked: true,
      };
    }
    const owner = config.toolApprovalContext;
    const scope = owner?.scopeForCall?.(call.name, call.args);
    approvalScope = scope;
    const assignmentId = scope?.assignmentId ??
      owner?.assignmentForCall?.(call.name, call.args) ?? owner?.assignmentId;
    approvedAssignment = assignmentId;
    const activity = signal ?? new AbortController().signal;
    if (
      activity.aborted || (owner?.scopeForCall && !scope) ||
      (owner?.assignmentForCall && !assignmentId) ||
      (owner?.isCurrent && !await owner.isCurrent(session.id))
    ) {
      return blocked;
    }
    let authorizeScoped: ToolExecutionContext["scopedApprovalCurrent"];
    if (scope?.inbox && owner) {
      if (!preToolResult.ruleId) return blocked;
      const original = structuredClone(call.args);
      const prepared = await owner?.prepareScopedCall?.(call.name, original);
      if (owner?.prepareScopedCall && !prepared) return blocked;
      if (prepared && typeof prepared !== "function") {
        return { resultText: prepared.message, blocked: true };
      }
      authorizeScoped = async (args) => {
        try {
          if (!isDeepStrictEqual(args, original) || activity.aborted ||
            configuredCurrent?.() === false || !await owner.isCurrent?.(session.id) ||
            !isDeepStrictEqual(owner.scopeForCall?.(call.name, call.args), scope) ||
            (prepared && !await prepared())) return false;
          const fresh = assembleSecurityContext(call, config);
          if (assessBumpersForToolCall(fresh.ctx, config, call) !== null ||
            config.planManager?.isToolBlocked(sessionKey, call.name, call.args) ||
            enforceIntegrationWriteDownPolicy(call, config).blocked) return false;
          const check = await evaluatePreToolCallHook(
            config, session, fresh.input, toolAuditInput(fresh.input, call, {}),
          );
          return !activity.aborted && configuredCurrent?.() !== false &&
            check.currentTaint === currentTaint &&
            check.result.action === "REQUIRE_APPROVAL" &&
            check.result.ruleId === preToolResult.ruleId &&
            isDeepStrictEqual(owner.scopeForCall?.(call.name, call.args), scope);
        } catch {
          return false;
        }
      };
      if (!await authorizeScoped(original)) return blocked;
    }
    retainedReadBinding = preToolResult.ruleId && !codingCliApproval
      ? owner?.retainedReadBinding?.(call.name, call.args, preToolResult.ruleId)
      : undefined;
    if (ownerRouteChanged()) return blocked;
    const release = await inbox.wait({
      ...(retainedReadBinding && { retainedReadBinding }),
      sessionId: session.id,
      runId: owner?.runId ?? exactToolApprovalRun(session.id) ?? session.id,
      assignmentId,
      ...(scope?.binding && { scopeBinding: scope.binding }),
      ...(scope?.inbox && {
        inbox: scope.inbox,
        authorizeScoped: () => authorizeScoped?.(call.args) ?? Promise.resolve(false),
      }),
      ...((scope?.inbox || call.name === sentinelIncidentRecommendationToolName ||
        call.name === sentinelScopeRuleToolName) && {
        canProject: () =>
          !activity.aborted && !!scope &&
          isDeepStrictEqual(owner?.scopeForCall?.(call.name, call.args), scope),
      }),
      tool: call.name,
      args: call.args,
      ruleId: preToolResult.ruleId,
      advise: scope?.inbox ? undefined : config.hookRunner.reviewApprovalAdvice,
      authorizeAdvice: async (profile, content) => {
        const taint = config.getSessionTaint?.() ?? currentTaint;
        if (
          activity.aborted || !canFlowTo(taint, "INTERNAL") ||
          (secCtx.resourceClassification &&
            !canFlowTo(secCtx.resourceClassification, "INTERNAL")) ||
          !isDeepStrictEqual(
            owner?.scopeForCall?.(call.name, call.args),
            scope,
          ) ||
          (owner?.isCurrent && !await owner.isCurrent(session.id))
        ) return false;
        const target = {
          target_classification: "INTERNAL",
          destination: profile.provider,
          operation: "tool_approval_advice",
        };
        const output = await config.hookRunner.evaluateHook("PRE_OUTPUT", {
          session: { ...session, taint },
          input: { ...target, content },
          auditInput: target,
        });
        return output.allowed && output.action === "ALLOW" &&
          !activity.aborted &&
          (config.getSessionTaint?.() ?? currentTaint) === taint &&
          isDeepStrictEqual(
            owner?.scopeForCall?.(call.name, call.args),
            scope,
          ) &&
          (!owner?.isCurrent || await owner.isCurrent(session.id));
      },
      signal: activity,
      turnSignal: approvalTurnSignal,
    });
    if (!release) return blocked;
    try {
      const fresh = assembleSecurityContext(call, config);
      currentContext = fresh.ctx;
      const check = await evaluatePreToolCallHook(
        config,
        session,
        fresh.input,
        toolAuditInput(fresh.input, call, {}),
      );
      const permits =
        (check.result.allowed && check.result.action === "ALLOW") ||
        (check.result.action === "REQUIRE_APPROVAL" &&
          check.result.ruleId === preToolResult.ruleId);
      if (
        !permits || activity.aborted ||
        (codingCliApproval && check.currentTaint !== currentTaint) ||
        assessBumpersForToolCall(currentContext, config, call) !== null ||
        config.planManager?.isToolBlocked(sessionKey, call.name, call.args) ||
        (owner?.scopeForCall && !isDeepStrictEqual(
          owner.scopeForCall(call.name, call.args),
          scope,
        )) ||
        (owner?.isCurrent && !await owner.isCurrent(session.id))
      ) return blocked;
      if (ownerRouteChanged() || authorizeScoped && !await authorizeScoped(call.args)) return blocked;
      approval = release.claim(call.args);
      if (!approval) return blocked;
      scopedApprovalCurrent = authorizeScoped;
    } finally {
      if (!approval) release.stale();
    }
  } else if (!preToolResult.allowed || preToolResult.action !== "ALLOW") {
    return {
      resultText: renderPolicyBlockExplanation(
        preToolResult.ruleId,
        secCtx,
        currentTaint,
      ),
      blocked: true,
    };
  }
  const approvedTemplate = approval ? structuredClone(call.args) : undefined;
  let handlerDenied = false;
  const deliveryReceipts: ((text: string) => boolean | void)[] = [];
  let outcome: "returned" | "blocked" | "failed" = "failed";
  try {
    const response = await dispatchApprovedToolCall(
      call,
      config,
      currentContext,
      recursiveSearchExecutor(
        call,
        config,
        session,
        sessionKey,
        async (name, input, context) => {
          if (scopedApprovalCurrent && !await scopedApprovalCurrent(input)) {
            handlerDenied = true;
            return "Error: The scoped tool approval is no longer current.";
          }
          return toolExecutor(name, input, {
            ...context,
            onDispatchDenied: () => {
              handlerDenied = true;
            },
            onResultDelivered: (accept) => deliveryReceipts.push(accept),
            ...(scopedApprovalCurrent && { scopedApprovalCurrent, preserveExactArguments: true }),
            async authorizeResolvedArguments(args) {
              if (scopedApprovalCurrent && !await scopedApprovalCurrent(args)) return false;
              const exact = { ...call, args };
              const fresh = assembleSecurityContext(exact, config);
              if (
                [
                  "url",
                  "path",
                  "directory",
                  "search_path",
                  "command",
                  "action",
                  "method",
                  "server",
                  "tool",
                  "destination",
                ].some((key) =>
                  !isDeepStrictEqual(args[key], call.args[key])
                ) ||
                !isDeepStrictEqual(fresh.ctx, currentContext) ||
                !isDeepStrictEqual(
                  { ...fresh.input, tool_call: call },
                  secInput,
                ) ||
                signal?.aborted ||
                (configuredCurrent && !configuredCurrent()) ||
                assessBumpersForToolCall(fresh.ctx, config, exact) !== null ||
                config.planManager?.isToolBlocked(sessionKey, name, args) ||
                enforceIntegrationWriteDownPolicy(exact, config).blocked
              ) return false;
              const { result, currentTaint } = await evaluatePreToolCallHook(
                config,
                session,
                { ...fresh.input, tool_call: call },
                {
                  tool_name: name,
                  operation: "resolve_tool_arguments",
                },
              );
              // An approval for an unresolved parameter cannot approve a changed
              // destination or grant a new operation that itself requires approval.
              const owner = config.toolApprovalContext;
              const approved = !!approval && !!approvedTemplate &&
                !!preToolResult.ruleId &&
                result.action === "REQUIRE_APPROVAL" &&
                result.ruleId === preToolResult.ruleId &&
                isDeepStrictEqual(call.args, approvedTemplate) &&
                isDeepStrictEqual(
                  owner?.scopeForCall?.(name, call.args),
                  approvalScope,
                ) &&
                (approvalScope?.assignmentId ??
                    owner?.assignmentForCall?.(name, call.args) ??
                    owner?.assignmentId) === approvedAssignment &&
                (!owner?.isCurrent || await owner.isCurrent(session.id));
              return ((result.allowed && result.action === "ALLOW") ||
                approved) &&
                !signal?.aborted &&
                (config.getSessionTaint?.() ?? session.taint) ===
                  currentTaint &&
                (configuredCurrent?.() ?? true);
            },
          });
        },
        signal,
      ),
      beforeAuthorizedDispatch &&
        (async () => {
          const commit = await beforeAuthorizedDispatch(
            approval ? preToolResult.ruleId ?? undefined : undefined,
          );
          if (!commit) return;
          const fresh = assembleSecurityContext(call, config);
          const { result } = await evaluatePreToolCallHook(
            config,
            session,
            fresh.input,
            toolAuditInput(fresh.input, call, projectedAuditArgs ?? {}),
          );
          const permits = (result.allowed && result.action === "ALLOW") ||
            (approval && result.action === "REQUIRE_APPROVAL" &&
              result.ruleId === preToolResult.ruleId);
          if (
            !permits || assessBumpersForToolCall(fresh.ctx, config, call) ||
            config.planManager?.isToolBlocked(
              sessionKey,
              call.name,
              call.args,
            ) ||
            enforceIntegrationWriteDownPolicy(call, config).blocked
          ) {
            throw new Error("Tool policy changed before dispatch.");
          }
          signal?.throwIfAborted();
          const active = config.toolApprovalContext?.isCurrent;
          if (active && !await active(session.id)) {
            throw new Error("The tool assignment is no longer active.");
          }
          signal?.throwIfAborted();
          if (configuredCurrent && !configuredCurrent()) {
            throw new Error("Tool configuration changed before dispatch.");
          }
          commit();
        }),
      signal,
      (call.exactOwnerGrant || call.name === "approve_skill" ||
          call.name === "withdraw_skill" ||
          call.name === "stage_skill_revision" ||
          call.name === "create_skill" ||
          (call.name === "mcp_manage" &&
            call.args.action === "refresh_tools") ||
          (approval && (codingCliApproval || chatGoalMutation(call.name, call.args) === "confirm" ||
            call.name === sentinelPlannerFindingToolName ||
            call.name === sentinelScopeRuleToolName ||
            call.name === sentinelIncidentRecommendationToolName)))
        ? {
          ownerSessionId: session.id,
          ...(approval && { toolApprovalRequestId: approval.requestId }),
          async reauthorizeOwnerApproval() {
            const fresh = assembleSecurityContext(call, config);
            if (
              !fresh.ctx.isOwner || fresh.ctx.isTrigger || signal?.aborted
            ) return false;
            const { result } = await evaluatePreToolCallHook(
              config,
              session,
              fresh.input,
              toolAuditInput(fresh.input, call, projectedAuditArgs ?? {}),
            );
            const allowed = (result.allowed && result.action === "ALLOW") ||
              (approval && result.action === "REQUIRE_APPROVAL" &&
                result.ruleId === preToolResult.ruleId);
            return !!allowed && !signal?.aborted &&
              (!codingCliApproval ||
                (config.getSessionTaint?.() ?? session.taint) === currentTaint) &&
              !assessBumpersForToolCall(fresh.ctx, config, call) &&
              !config.planManager?.isToolBlocked(
                sessionKey,
                call.name,
                call.args,
              ) &&
              !enforceIntegrationWriteDownPolicy(call, config).blocked;
          },
        }
        : approval && (parseCustomToolMutation(call.name, call.args) ||
            parseMcpLifecycleIntent(call.name, call.args) ||
            chatGoalMutation(call.name, call.args))
        ? {
          toolApprovalRequestId: approval.requestId,
          ownerSessionId: session.id,
        }
        : undefined,
      configuredCurrent,
    );
    if (!response.blocked && !response.handlerThrew && !handlerDenied) {
      approval?.recordHandlerReturn();
    }
    const reviewed = await enforcePostToolResponse(
      call.name,
      config,
      session,
      response,
    );
    const resultBlocked = isResultBlocked?.() === true;
    const permitted = handlerDenied || resultBlocked
      ? { ...reviewed, blocked: true }
      : reviewed;
    if (configuredCurrent && !configuredCurrent()) {
      outcome = "blocked";
      return {
        resultText: "Error: Tool configuration changed before result delivery.",
        blocked: true,
      };
    }
    if (!permitted.blocked) {
      try {
        if (
          persistApprovedResponse &&
          !await persistApprovedResponse(
            permitted.resultText,
            response.handlerThrew,
          )
        ) {
          outcome = "blocked";
          return {
            resultText: "Error: Tool authority changed before result delivery.",
            blocked: true,
          };
        }
      } catch {
        return {
          resultText: "Error: Tool result could not be recorded.",
          blocked: true,
        };
      }
      config.onAuthorizedToolResponse?.(
        call.name,
        call.args,
        permitted.resultText,
      );
    }
    outcome = permitted.blocked
      ? "blocked"
      : permitted.resultText.startsWith("Error:")
      ? "failed"
      : "returned";
    if (outcome === "returned" && approval && retainedReadBinding) {
      retainedResultSha256 = await computeContentHash(permitted.resultText);
    }
    if (
      deliveryReceipts.length && !reviewed.blocked && !resultBlocked &&
      !response.handlerThrew
    ) {
      const acceptDelivery = (text: string) => {
        let advanced = false;
        for (const accept of deliveryReceipts.splice(0)) {
          if (accept(text) === true) advanced = true;
        }
        return advanced;
      };
      if (deferResultDelivery) return { ...permitted, acceptDelivery };
      acceptDelivery(permitted.resultText);
    }
    return permitted;
  } finally {
    const receipt = approval?.finish(outcome, retainedResultSha256);
    if (
      receipt && outcome === "returned" && approval && preToolResult.ruleId &&
      inbox
    ) {
      const requestId = approval.requestId;
      const owner = config.toolApprovalContext;
      bindCachedApproval?.(async (ruleId) =>
        ruleId === preToolResult.ruleId &&
        inbox.hasReturnedApproval(requestId, session.id, call.name) &&
        (approvalScope?.assignmentId ??
            owner?.assignmentForCall?.(call.name, call.args) ??
            owner?.assignmentId) === approvedAssignment &&
        isDeepStrictEqual(
          owner?.scopeForCall?.(call.name, call.args),
          approvalScope,
        ) &&
        (!owner?.isCurrent || await owner.isCurrent(session.id))
      );
    }
  }
}

/** Gate a completed tool response before formatting, persistence or model use. */
export async function enforcePostToolResponse(
  toolName: string,
  config: OrchestratorConfig,
  session: SessionState,
  response: { resultText: string; blocked: boolean },
): Promise<{ resultText: string; blocked: boolean }> {
  if (response.blocked) return response;
  try {
    const taint = config.getSessionTaint?.() ?? session.taint;
    const hookSession = taint === session.taint
      ? session
      : { ...session, taint };
    const metadata = {
      tool_name: toolName,
      session_taint: taint,
      response_length: response.resultText.length,
    };
    const decision = await config.hookRunner.evaluateHook(
      "POST_TOOL_RESPONSE",
      {
        session: hookSession,
        input: { ...metadata, tool_response: response.resultText },
        auditInput: metadata,
      },
    );
    if (
      decision.allowed && decision.action === "ALLOW" &&
      (config.getSessionTaint?.() ?? session.taint) === taint
    ) return response;
  } catch {
    // Tool output and hook exceptions may contain classified data.
  }
  return { resultText: "Tool response withheld by policy.", blocked: true };
}

function toolAuditInput(
  input: Record<string, unknown>,
  call: RecoveryToolCall,
  args: Record<string, unknown>,
) {
  return {
    ...input,
    tool_call: {
      name: call.name,
      ...(call.id !== undefined && { id: call.id }),
      args,
    },
  };
}

/** Reauthorize projected checkpoint results before restoring them to model history. */
export async function authorizeSavedToolResponses(
  history: readonly HistoryEntry[],
  calls: NonNullable<ProcessMessageOptions["resumeToolCalls"]>,
  config: OrchestratorConfig,
  session: SessionState,
  signal?: AbortSignal,
): Promise<boolean> {
  const results: { name?: string; toolCallId?: string; text: string }[] = [];
  const checkReceipts = calls.some(({ resultReceipt }) => !!resultReceipt);
  const requests = new Map<string, ParsedToolCall>();
  for (const entry of history) {
    if (checkReceipts && entry.role === "assistant" && entry.tool_calls) {
      const parsed = parseNativeToolCalls(entry.tool_calls, log, true);
      if (parsed.length !== entry.tool_calls.length) return false;
      for (const request of parsed) {
        if (!request.id || request.argsParseError || requests.has(request.id)) {
          return false;
        }
        requests.set(request.id, request);
      }
    } else if (entry.role === "tool") {
      if (typeof entry.content !== "string") return false;
      results.push({ toolCallId: entry.tool_call_id, text: entry.content });
    } else if (
      entry.role === "user" && typeof entry.content === "string" &&
      entry.content.startsWith('[TOOL_RESULT name="')
    ) {
      const frames = [...entry.content.matchAll(
        /\[TOOL_RESULT name="([A-Za-z_][A-Za-z0-9_.:-]{0,127})"\]\n([\s\S]*?)\n\[\/TOOL_RESULT\]/g,
      )];
      if (frames.map(([frame]) => frame).join("\n\n") !== entry.content) {
        return false;
      }
      results.push(...frames.map(([, name, text]) => ({ name, text })));
    }
  }
  if (calls.length !== results.length) return false;
  const stillConfigured: (() => boolean)[] = [];
  for (const [index, { name, toolCallId, text }] of results.entries()) {
    const { name: tool, args, resultReceipt } = calls[index];
    if (signal?.aborted || (name !== undefined && name !== tool)) return false;
    if (resultReceipt) {
      if (name === undefined) {
        if (toolCallId !== resultReceipt.toolCallId) return false;
        const request = requests.get(toolCallId);
        if (request?.name !== tool || !isDeepStrictEqual(request.args, args)) {
          return false;
        }
        requests.delete(toolCallId);
      }
      if (await computeContentHash(text) !== resultReceipt.sha256) return false;
    }
    const definition = config.tools?.find((entry) => entry.name === tool) ??
      config.getExtraTools?.().find((entry) => entry.name === tool);
    if (definition?.bindingRevision) {
      try {
        if (JSON.parse(text)?.revision !== definition.bindingRevision) {
          return false;
        }
      } catch {
        return false;
      }
    }
    const configured = config.configureToolCall?.(tool, args);
    if (
      configured &&
      (!configured.isCurrent() || !isDeepStrictEqual(configured.args, args))
    ) return false;
    if (configured) stillConfigured.push(configured.isCurrent);
    const decision = await enforcePostToolResponse(tool, config, session, {
      resultText: text,
      blocked: false,
    });
    if (decision.blocked || (configured && !configured.isCurrent())) {
      return false;
    }
  }
  return !signal?.aborted && requests.size === 0 &&
    stillConfigured.every((valid) => valid());
}

/** Re-evaluate a trusted saved read against current tool policy without dispatch. */
export async function authorizeSavedToolCalls(
  calls: readonly RecoveryToolCall[],
  config: OrchestratorConfig,
  session: SessionState,
  persistence?: Partial<
    Pick<
      RecoveryToolPersistence,
      "projectCall" | "acceptsSavedApproval"
    >
  >,
  signal?: AbortSignal,
  acceptsCachedApproval?: (
    call: RecoveryToolCall,
    ruleId: string,
  ) => Promise<boolean>,
) {
  if (!Array.isArray(calls) || calls.length > 128) return false;
  const stillConfigured: (() => boolean)[] = [];
  try {
    for (const call of calls) {
      if (
        signal?.aborted || !call || call.malformed ||
        typeof call.name !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(call.name) ||
        !call.args || typeof call.args !== "object" || Array.isArray(call.args)
      ) return false;
      if (call.name === sleepTool.name && !permitsSleepRole(config)) {
        return false;
      }
      const configured = config.configureToolCall?.(call.name, call.args);
      if (
        configured &&
        (!configured.isCurrent() ||
          !isDeepStrictEqual(configured.args, call.args))
      ) return false;
      if (configured) stillConfigured.push(configured.isCurrent);
      const projected = persistence?.projectCall?.({
        ...call,
        args: structuredClone(call.args),
      });
      if (persistence?.projectCall && !projected) return false;
      if (config.planManager?.isToolBlocked(session.id, call.name, call.args)) {
        return false;
      }
      const { input, ctx } = assembleSecurityContext(call, config);
      if (assessBumpersForToolCall(ctx, config, call)) return false;
      const decision = await evaluatePreToolCallHook(
        config,
        session,
        input,
        toolAuditInput(input, call, projected ?? {}),
      );
      if (
        (config.getSessionTaint?.() ?? session.taint) !==
          decision.currentTaint ||
        (configured && !configured.isCurrent())
      ) return false;
      const { allowed, action, ruleId } = decision.result;
      if (allowed && action === "ALLOW") continue;
      if (
        action === "REQUIRE_APPROVAL" && ruleId &&
        (persistence?.acceptsSavedApproval?.(call, ruleId) ||
          (acceptsCachedApproval &&
            await acceptsCachedApproval(call, ruleId))) &&
        (config.getSessionTaint?.() ?? session.taint) === decision.currentTaint
      ) continue;
      return false;
    }
    return !signal?.aborted && stillConfigured.every((valid) => valid());
  } catch {
    return false;
  }
}

/** @deprecated Use invokePlanModeToolCall instead */
export const executePlanModeToolCall = invokePlanModeToolCall;

/** @deprecated Use enforceIntegrationWriteDownPolicy instead */
export const checkIntegrationWriteDown = enforceIntegrationWriteDownPolicy;

/** @deprecated Use assessBumpersForToolCall instead */
export const checkBumpersForToolCall = assessBumpersForToolCall;

/** @deprecated Use dispatchSecurityEnforcedToolCall instead */
export const executeSecurityEnforcedToolCall = dispatchSecurityEnforcedToolCall;
