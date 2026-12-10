/**
 * Reads skill inventory, usage history, and visibility.
 *
 * @module
 */

import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { canFlowTo } from "../../../core/types/classification.ts";
import { enforceSkillClassificationCeiling } from "../enforcer.ts";
import { redactCredentialText } from "../../../core/logger/redactor.ts";

import {
  type SkillHistoryRun,
  type SkillToolContext,
  type SkillType,
  skillType,
  validSkillSelector,
} from "./context.ts";

function parseSkillHistoryRun(
  kind: unknown,
  id: unknown,
): SkillHistoryRun | undefined | null {
  if (kind === undefined && id === undefined) return;
  return (kind === "delegated" || kind === "scheduled") &&
      typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/.test(id)
    ? { kind, id }
    : null;
}

/** Summarize recorded usage of skills visible to the current session. */
export async function executeSkillUsage(
  ctx: SkillToolContext,
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): Promise<string> {
  const isCurrentOwner = dispatch?.isCurrentInteractiveOwner;
  if (
    !isCurrentOwner?.() || !ctx.loadOwnerSkillHistory || !ctx.getSessionTaint
  ) {
    return "Error: Skill history requires the active owner session.";
  }
  const { skill_name, type, limit = 25 } = input;
  const run = parseSkillHistoryRun(input.run_kind, input.run_id);
  if (
    Object.keys(input).some((key) =>
      !["skill_name", "type", "limit", "run_id", "run_kind"].includes(key)
    ) ||
    !validSkillSelector(skill_name) ||
    (type !== "BUNDLED" && type !== "USER_PROVIDED") ||
    run === null ||
    typeof limit !== "number" || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > 50
  ) return "Error: Invalid skill history selector.";

  const history = await ctx.loadOwnerSkillHistory(run);
  if (!isCurrentOwner() || !history) {
    return "Error: Skill history is unavailable.";
  }
  const taint = ctx.getSessionTaint();
  const calls = [];
  for (const row of history.toReversed()) {
    if (
      row.role !== "tool_call" || row.tool_name !== "read_skill" ||
      row.tool_args?.type !== type ||
      row.tool_args?.skill_name !== skill_name ||
      !canFlowTo(row.classification, taint)
    ) continue;
    try {
      const receipt = JSON.parse(row.content);
      if (
        receipt?.found !== true || receipt.type !== type ||
        receipt.skill_name !== skill_name
      ) continue;
    } catch {
      continue;
    }
    calls.push({
      message_id: row.message_id,
      accessed_at: row.timestamp,
      ...(row.lineage_id && { lineage_id: row.lineage_id }),
    });
    if (calls.length >= limit) break;
  }
  return JSON.stringify({ calls, ...(run && { run }), _classification: taint });
}

/** List requests for unavailable skills visible to the current session. */
export async function executeUnavailableSkillRequests(
  ctx: SkillToolContext,
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): Promise<string> {
  const isCurrentOwner = dispatch?.isCurrentInteractiveOwner;
  if (
    !isCurrentOwner?.() || !ctx.loadOwnerSkillHistory || !ctx.getSessionTaint
  ) {
    return "Error: Skill history requires the active owner session.";
  }
  const { limit = 25 } = input;
  const run = parseSkillHistoryRun(input.run_kind, input.run_id);
  if (
    Object.keys(input).some((key) =>
      !["limit", "run_id", "run_kind"].includes(key)
    ) ||
    run === null ||
    typeof limit !== "number" || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > 50
  ) return "Error: Invalid unavailable skill request limit.";

  const history = await ctx.loadOwnerSkillHistory(run);
  if (!isCurrentOwner() || !history) {
    return "Error: Skill history is unavailable.";
  }
  const taint = ctx.getSessionTaint();
  const groups = new Map<string, {
    skill_name: string;
    type: SkillType;
    calls: number;
    last_requested_at: string;
  }>();
  for (const row of history.toReversed()) {
    const selector = row.tool_args?.skill_name;
    const type = row.tool_args?.type;
    if (
      row.role !== "tool_call" || row.tool_name !== "read_skill" ||
      !validSkillSelector(selector) ||
      redactCredentialText(selector) !== selector ||
      (type !== "BUNDLED" && type !== "USER_PROVIDED") ||
      !canFlowTo(row.classification, taint)
    ) continue;
    try {
      const receipt = JSON.parse(row.content);
      if (
        receipt?.found !== false || receipt.type !== type ||
        receipt.skill_name !== selector
      ) continue;
    } catch {
      continue;
    }
    const key = type + "/" + selector;
    const prior = groups.get(key);
    if (prior) prior.calls++;
    else {
      groups.set(key, {
        skill_name: selector,
        type,
        calls: 1,
        last_requested_at: row.timestamp,
      });
    }
  }
  const unavailable = [...groups.entries()].sort(([left, a], [right, b]) =>
    b.calls - a.calls || left.localeCompare(right)
  ).slice(0, limit).map(([, group]) => group);
  return JSON.stringify({
    unavailable,
    ...(run && { run }),
    _classification: taint,
  });
}

/** List reviewed agent profiles that reference the requested skill. */
export function executeSkillVisibility(
  ctx: SkillToolContext,
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): string {
  const owner = dispatch?.isCurrentInteractiveOwner;
  const { skill_name } = input;
  if (
    !owner?.() || !ctx.listReviewedAgentProfiles || !ctx.getSessionTaint ||
    !canFlowTo("INTERNAL", ctx.getSessionTaint()) ||
    !validSkillSelector(skill_name) ||
    Object.keys(input).some((key) => key !== "skill_name")
  ) {
    return "Error: Skill visibility requires an authorized owner skill selector.";
  }
  const bindings = ctx.listReviewedAgentProfiles().flatMap((profile) => {
    const { id, version, definition } = profile;
    if (
      !definition ||
      (definition.tools && !definition.tools.includes("read_skill")) ||
      (definition.skills && !definition.skills.includes(skill_name))
    ) return [];
    return [{
      profile_id: id,
      profile_version: version,
      grant: definition.skills ? "explicit" : "inherited",
    }];
  });
  if (!owner()) return "Error: The owner session is no longer active.";
  return JSON.stringify({
    skill_name,
    profiles: bindings,
    _classification: "INTERNAL",
  });
}

/** List discovered skills allowed by the current classification ceiling. */
export async function executeListSkills(
  ctx: SkillToolContext,
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): Promise<string> {
  const isCurrentOwner = dispatch?.isCurrentInteractiveOwner;
  if (!isCurrentOwner?.() || !ctx.getSessionTaint) {
    return "Error: Skill discovery requires the active owner session.";
  }
  const { type, after, limit = 25 } = input;
  if (
    Object.keys(input).some((key) =>
      !["type", "after", "limit"].includes(key)
    ) ||
    (type !== undefined && type !== "BUNDLED" && type !== "USER_PROVIDED") ||
    (after !== undefined && !validSkillSelector(after)) ||
    typeof limit !== "number" || !Number.isSafeInteger(limit) ||
    limit < 1 || limit > 100
  ) return "Error: Invalid skill listing filter or cursor.";

  const skills = await ctx.skillLoader.discover();
  if (!isCurrentOwner()) return "Error: The owner session is no longer active.";
  const taint = ctx.getSessionTaint();
  const candidates = skills.filter((skill) =>
    validSkillSelector(skill.name) &&
    (type === undefined || skillType(skill.source) === type) &&
    (after === undefined || skill.name > after) &&
    !enforceSkillClassificationCeiling(taint, skill)
  ).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const page = candidates.slice(0, limit);
  return JSON.stringify({
    skills: page.map((skill) => ({
      name: skill.name,
      type: skillType(skill.source),
      source: skill.source,
      classification_ceiling: skill.classificationCeiling,
      version:
        typeof skill.version === "string" && skill.version.length <= 80 &&
          /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)*$/.test(skill.version)
          ? skill.version
          : null,
    })),
    next_after: candidates.length > limit ? page.at(-1)?.name : null,
    _classification: taint,
  });
}
