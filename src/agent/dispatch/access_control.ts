/**
 * Tool access control and enforcement wrapper.
 *
 * Enforces trigger/non-owner tool ceilings, escalates taint from
 * response classifications, resolves secret references, and wraps
 * the raw tool executor with the enforcement pipeline.
 *
 * Tool prefix taint escalation is handled conditionally in tool_dispatch.ts
 * to avoid double-escalation with resource-classified tools.
 *
 * @module
 */

export class ProtectedToolExecutionError extends Error {}
import type { ToolExecutionContext } from "../../core/types/tool.ts";
import { chatGoalMutation } from "../../core/chat_goal_intent.ts";
import { resolve } from "@std/path";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import {
  canFlowTo,
  parseClassification,
} from "../../core/types/classification.ts";
import { resolveSecretRefs } from "../../core/secrets/resolver.ts";
import type { SecretStore } from "../../core/secrets/backends/secret_store.ts";
import {
  createGatedKeychain,
  createSecretAccessGate,
  createSecretClassifier,
} from "../../core/secrets/classification/mod.ts";
import {
  createDefaultSecretAccessRules,
  evaluateSecretAccessPolicy,
} from "../../core/policy/hooks/mod.ts";
import type {
  OrchestratorConfig,
  ToolExecutor,
} from "../orchestrator/orchestrator_types.ts";
import { OWNER_PLUGIN_TOOLS } from "../../core/security/constants.ts";
import type { ToolFloorRegistry } from "../../core/security/tool_floors.ts";
import { createLogger } from "../../core/logger/mod.ts";

const log = createLogger("access-control");

// ─── Access control checks ──────────────────────────────────────────────────

/** Check trigger tool access ceiling. Returns error message or null. */
export function enforceTriggerToolCeiling(
  name: string,
  ceiling: ClassificationLevel | null,
  toolClassifications:
    | ReadonlyMap<string, ClassificationLevel>
    | undefined,
  toolFloorRegistry?: ToolFloorRegistry,
): string | null {
  if (ceiling === null || !toolClassifications) return null;
  for (const [prefix, level] of toolClassifications) {
    if (name.startsWith(prefix)) {
      if (!canFlowTo(level, ceiling)) {
        return `Error: ${name} (classified ${level}) exceeds trigger ceiling ${ceiling}. Access denied.`;
      }
      return null;
    }
  }
  const floor = toolFloorRegistry?.getFloor(name) ?? null;
  if (floor !== null && !canFlowTo(floor, ceiling)) {
    return `Error: ${name} (classified ${floor}) exceeds trigger ceiling ${ceiling}. Access denied.`;
  }
  return null;
}

/** Check non-owner tool access ceiling. Returns error message or null. */
export function enforceNonOwnerToolCeiling(
  name: string,
  ceiling: ClassificationLevel | null,
  toolClassifications:
    | ReadonlyMap<string, ClassificationLevel>
    | undefined,
  toolFloorRegistry?: ToolFloorRegistry,
): string | null {
  if (ceiling === null) {
    return `Error: Tool calls are not available in this session.`;
  }
  // A missing classification map must NOT allow every tool: fall through to
  // the floor check and the default-deny below (default deny, not allow).
  for (const [prefix, level] of toolClassifications ?? []) {
    if (name.startsWith(prefix)) {
      if (!canFlowTo(level, ceiling)) {
        return `Error: ${name} (classified ${level}) exceeds session ceiling ${ceiling}. Access denied.`;
      }
      return null;
    }
  }
  const floor = toolFloorRegistry?.getFloor(name) ?? null;
  if (floor !== null) {
    if (!canFlowTo(floor, ceiling)) {
      return `Error: ${name} (classified ${floor}) exceeds session ceiling ${ceiling}. Access denied.`;
    }
    return null;
  }
  return `Error: Tool calls are not available in this session.`;
}

/** Escalate session taint when calling a classified tool prefix or floored tool. */
export function escalateToolPrefixTaint(
  name: string,
  toolClassifications:
    | ReadonlyMap<string, ClassificationLevel>
    | undefined,
  escalateTaint:
    | ((level: ClassificationLevel, reason: string) => void)
    | undefined,
  toolFloorRegistry?: ToolFloorRegistry,
): void {
  if (!escalateTaint) return;
  if (toolClassifications) {
    for (const [prefix, level] of toolClassifications) {
      if (name.startsWith(prefix)) {
        log.warn("Escalating taint from tool prefix match", {
          operation: "escalateToolPrefixTaint",
          toolName: name,
          classificationLevel: level,
        });
        escalateTaint(level, `Tool call: ${name}`);
        return;
      }
    }
  }
  const floor = toolFloorRegistry?.getFloor(name) ?? null;
  if (floor !== null) {
    log.warn("Escalating taint from tool floor", {
      operation: "escalateToolFloorTaint",
      toolName: name,
      classificationLevel: floor,
    });
    escalateTaint(floor, `Tool call: ${name}`);
  }
}

/** Find the first `_classification` string in a parsed JSON value. */
function findClassification(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj._classification === "string") return obj._classification;
  for (const v of Object.values(obj)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        if (
          item && typeof item === "object" &&
          typeof (item as Record<string, unknown>)._classification === "string"
        ) {
          return (item as Record<string, unknown>)._classification as string;
        }
      }
    }
  }
  return null;
}

/** Escalate taint from _classification field in tool response JSON. */
export function escalateResponseClassification(
  result: string,
  escalateTaint:
    | ((level: ClassificationLevel, reason: string) => void)
    | undefined,
  toolName: string,
  omitInvalidValue = false,
): void {
  if (!escalateTaint) return;
  try {
    const parsed = JSON.parse(result);
    const cls = findClassification(parsed);
    if (cls === null) return;
    // The _classification value comes from untrusted tool output; only a
    // valid lattice level may drive taint. Reject anything else so a crafted
    // response cannot corrupt session.taint into a non-enumerable value.
    const level = parseClassification(cls);
    if (!level.ok) {
      log.warn("Ignoring invalid _classification in tool response", {
        operation: "escalateResponseClassification",
        toolName,
        ...(!omitInvalidValue && { value: cls.slice(0, 40) }),
      });
      return;
    }
    escalateTaint(level.value, `Tool response: ${toolName}`);
  } catch {
    /* Not JSON or no _classification — expected for most tools */
  }
}

// ─── Tool executor wrapper ───────────────────────────────────────────────────

/** Enforce access control for trigger and non-owner sessions. */
function enforceAccessControl(
  name: string,
  config: OrchestratorConfig,
): string | null {
  const isActiveTrigger = config.isTriggerSession?.() ?? false;
  if (
    OWNER_PLUGIN_TOOLS.has(name) &&
    (isActiveTrigger || config.isOwnerSession?.() !== true)
  ) {
    return `Error: ${name} requires the active owner session.`;
  }
  if (isActiveTrigger) {
    return enforceTriggerToolCeiling(
      name,
      config.getNonOwnerCeiling?.() ?? null,
      config.toolClassifications,
      config.toolFloorRegistry,
    );
  }
  if (config.isOwnerSession && !config.isOwnerSession()) {
    return enforceNonOwnerToolCeiling(
      name,
      config.getNonOwnerCeiling?.() ?? null,
      config.toolClassifications,
      config.toolFloorRegistry,
    );
  }
  return null;
}

/**
 * Wrap the configured secret store with the classification access gate.
 *
 * Every `{{secret:}}` resolution is classified, checked against the
 * SECRET_ACCESS policy (deny RESTRICTED in background sessions), and
 * escalates session taint to the secret's classification. Denied names
 * are collected into `denied` so the caller can report them distinctly
 * from missing secrets.
 */
function gateSecretStore(
  store: SecretStore,
  config: OrchestratorConfig,
  denied: string[],
): SecretStore {
  const isBackground = () => config.isTriggerSession?.() ?? false;
  const rules = createDefaultSecretAccessRules();
  const gate = createSecretAccessGate({
    classifier: createSecretClassifier({
      mappings: [],
      defaultLevel: "INTERNAL",
    }),
    hookDispatcher: (input) => {
      const result = evaluateSecretAccessPolicy(input, rules, isBackground());
      if (result.action === "DENY") denied.push(input.secretName);
      return Promise.resolve(result);
    },
  });
  return createGatedKeychain({
    inner: store,
    gate,
    provider: "keychain",
    getSessionTaint: () => config.getSessionTaint?.() ?? "PUBLIC",
    getIsBackground: isBackground,
    onEscalate: (level) => config.escalateTaint?.(level, "Secret access"),
  });
}

/** Resolve secret references in tool input, returning error or resolved input. */
async function resolveToolSecrets(
  input: Record<string, unknown>,
  config: OrchestratorConfig,
): Promise<{ resolved: Record<string, unknown>; error: string | null }> {
  if (!config.secretStore) return { resolved: input, error: null };
  const denied: string[] = [];
  const gatedStore = gateSecretStore(config.secretStore, config, denied);
  const resolution = await resolveSecretRefs(input, gatedStore);
  if (!resolution.ok) return { resolved: input, error: null };
  if (denied.length > 0) {
    return {
      resolved: input,
      error: `Error: Secret access denied by policy: ${
        denied.map((n) => `'${n}'`).join(", ")
      }.`,
    };
  }
  if (resolution.value.missing.length > 0) {
    return {
      resolved: input,
      error:
        `Error: The following secrets were referenced but not found in the secret store: ${
          resolution.value.missing.map((n) => `'${n}'`).join(", ")
        }. Use secret_save to store them first.`,
    };
  }
  return { resolved: resolution.value.resolved, error: null };
}

/** Create the classification-enforcing tool executor wrapper. */
export function wrapToolExecutorWithEnforcement(
  rawToolExecutor: ToolExecutor,
  config: OrchestratorConfig,
  protectResolvedSecrets = false,
): ToolExecutor {
  return async (
    name: string,
    input: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string> => {
    const accessErr = enforceAccessControl(name, config);
    const deny = (message: string) => {
      context?.onDispatchDenied?.();
      return message;
    };
    if (accessErr) return deny(accessErr);

    try {
      // Keep approved text exact. Workflow steps resolve their own references
      // after the harness authorizes the concrete tool and destination.
      const { resolved, error } =
        context?.todoAuthorization || name === "glob_files" ||
          name === "workflow_run" || name === "workflow_save" ||
          context?.preserveExactArguments ||
          chatGoalMutation(name, input)
          ? { resolved: input, error: null }
          : await resolveToolSecrets(input, config);
      if (error) {
        return deny(
          protectResolvedSecrets
            ? "Error: Protected tool arguments could not be resolved."
            : error,
        );
      }
      if (
        resolved !== input && context?.authorizeResolvedArguments &&
        !await context.authorizeResolvedArguments(resolved)
      ) {
        return deny("Error: Resolved tool arguments were denied by policy.");
      }
      if (context?.isDispatchCurrent && !context.isDispatchCurrent()) {
        return deny(
          "Error: Tool is unavailable under the current configuration.",
        );
      }
      const usedResolvedSecret = protectResolvedSecrets && resolved !== input;
      const result = await rawToolExecutor(
        name,
        resolved,
        name === "glob_files"
          ? {
            ...context,
            classifyWorkspaceRead: workspaceReadClassifier(config),
          }
          : context,
      );
      if (usedResolvedSecret) {
        return "Tool completed. Its result was withheld because protected arguments were used.";
      }
      escalateResponseClassification(
        result,
        config.escalateTaint,
        name,
        protectResolvedSecrets,
      );
      return result;
    } catch (error) {
      if (!protectResolvedSecrets) throw error;
      throw new ProtectedToolExecutionError();
    }
  };
}

function workspaceReadClassifier(
  config: OrchestratorConfig,
): ToolExecutionContext["classifyWorkspaceRead"] {
  const workspace = config.getWorkspacePath?.();
  const classifier = config.pathClassifier;
  if (!workspace || !classifier) return;
  return (path) => {
    if (
      !path || path.includes("\\") ||
      path.split("/").some((part) =>
        part === "" || part === "." || part === ".."
      )
    ) return null;
    const level = classifier.classifyRealPath(
      resolve(workspace, path),
    ).classification;
    const ceiling = config.getNonOwnerCeiling?.() ??
      (config.isOwnerSession?.() === true
        ? "RESTRICTED"
        : config.getSessionTaint?.() ?? "PUBLIC");
    return canFlowTo(level, ceiling) ? level : null;
  };
}
