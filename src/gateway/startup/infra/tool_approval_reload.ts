/**
 * Keeps the `tool_approval` rules of the gateway policy engines in step with
 * the configuration, so a reload replaces them without a restart.
 *
 * The engines to update are passed in by the caller (the config reload
 * context holds every engine built at startup); this module keeps no state.
 *
 * @module
 */

import type { PolicyEngine } from "../../../core/policy/engine.ts";
import { createToolApprovalRules } from "../../../core/policy/hooks/hooks.ts";

/** ID prefix of every rule created from the `tool_approval` setting. */
const TOOL_APPROVAL_RULE_PREFIX = "tool-approval:";

/** Replace the engine's tool-approval rules with the given set. */
function replaceRules(
  engine: PolicyEngine,
  rules: ReturnType<typeof createToolApprovalRules>,
): void {
  for (const rule of engine.getRules("PRE_TOOL_CALL")) {
    if (rule.id.startsWith(TOOL_APPROVAL_RULE_PREFIX)) {
      engine.removeRule(rule.id);
    }
  }
  for (const rule of rules) engine.addRule(rule);
}

/**
 * Add the configured tool-approval rules to a policy engine, replacing any it
 * already holds. Throws when the setting is invalid.
 */
export function installToolApprovalRules(
  engine: PolicyEngine,
  toolApproval: unknown,
): void {
  replaceRules(engine, createToolApprovalRules(toolApproval));
}

/**
 * Validate a new `tool_approval` setting. The returned function swaps the
 * rules in each given engine; nothing changes until it is called.
 */
export function stageToolApprovalRules(
  engines: readonly PolicyEngine[],
  toolApproval: unknown,
): () => void {
  const rules = createToolApprovalRules(toolApproval);
  return () => {
    for (const engine of engines) replaceRules(engine, rules);
  };
}
