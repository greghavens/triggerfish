/**
 * Inspects, approves, and withdraws skill drafts.
 *
 * @module
 */

import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { enforceSkillClassificationCeiling } from "../enforcer.ts";
import { fenceExternalMetadata } from "../../../core/security/prompt_fencing.ts";

import {
  scanSkillPackage,
  type SkillToolContext,
  validSkillSelector,
} from "../operations/mod.ts";

/** Inspect, approve, or withdraw a skill draft for its owner. */
export async function executeDraftAction(
  ctx: SkillToolContext,
  name: "inspect_skill_draft" | "approve_skill" | "withdraw_skill",
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): Promise<string> {
  const owner = dispatch?.isCurrentInteractiveOwner;
  const currentTaint = ctx.getSessionTaint;
  const inspection = name === "inspect_skill_draft";
  if (
    !owner?.() || !currentTaint || !ctx.skillLoader.inspectDraft ||
    !ctx.skillScanner
  ) {
    return "Error: Draft administration requires the active owner session and a configured workspace.";
  }
  const { skill_name: skillName, digest } = input;
  if (
    !validSkillSelector(skillName) ||
    Object.keys(input).some((key) =>
      key !== "skill_name" && (inspection || key !== "digest")
    ) ||
    (!inspection &&
      (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)))
  ) return "Error: Select an exact skill draft and its digest.";

  const draft = await ctx.skillLoader.inspectDraft(skillName);
  if (!draft || (!inspection && draft.skill.contentHash !== digest)) {
    return "Error: The selected skill draft or digest is unavailable.";
  }
  const applicable = () =>
    owner() &&
    !enforceSkillClassificationCeiling(currentTaint(), draft.skill);
  if (!applicable()) {
    return "Error: Draft administration is outside the active owner scope.";
  }
  const approval = draft.approvals?.get(draft.skill.contentHash);
  if (name === "withdraw_skill") {
    if (!approval || typeof digest !== "string") {
      return "Error: The selected skill approval is unavailable.";
    }
    const project = (withdrawal: NonNullable<typeof approval.withdrawal>) =>
      JSON.stringify({ withdrawal, _classification: currentTaint() });
    if (approval.withdrawal) return project(approval.withdrawal);
    if (
      !ctx.getConfirmPrompt || !ctx.skillLoader.withdrawDraft ||
      !dispatch?.reauthorizeOwnerApproval || !dispatch.ownerSessionId
    ) return "Error: The confirmation channel is unavailable.";
    const confirmed = await ctx.getConfirmPrompt()(
      `Withdraw workspace skill '${skillName}' with SHA-256 ${digest}?`,
    );
    if (!confirmed) return "The owner declined the skill withdrawal.";
    if (!applicable() || !await dispatch.reauthorizeOwnerApproval()) {
      return "Error: Owner authorization changed before skill withdrawal.";
    }
    const withdrawal = await ctx.skillLoader.withdrawDraft(
      skillName,
      digest,
      approval.receiptId,
      dispatch.ownerSessionId,
      applicable,
    );
    return withdrawal
      ? project(withdrawal)
      : "Error: The skill or its approval changed before withdrawal.";
  }
  if (!inspection && approval?.withdrawal) {
    return "Error: This exact skill draft approval was withdrawn.";
  }
  const scan = await scanSkillPackage(ctx.skillScanner, draft.content);
  if (!applicable()) {
    return "Error: Draft administration is outside the active owner scope.";
  }
  if (inspection) {
    return JSON.stringify({
      skill_name: skillName,
      digest: draft.skill.contentHash,
      classification_ceiling: draft.skill.classificationCeiling,
      reviewable: scan.ok,
      ...(scan.ok &&
        {
          content: fenceExternalMetadata(
            draft.content,
            "workspace-skill-draft",
          ),
        }),
      approval: draft.skill.draftApproval ?? null,
      ...(approval?.withdrawal && { withdrawal: approval.withdrawal }),
      approval_history: [...draft.approvals?.values() ?? []]
        .sort((a, b) => b.approvedAt.localeCompare(a.approvedAt))
        .slice(0, 20),
      _classification: currentTaint(),
    });
  }
  if (!scan.ok) {
    return "Error: The draft was blocked by the skill security scanner.";
  }
  if (
    !ctx.getConfirmPrompt || !ctx.skillLoader.approveDraft ||
    !dispatch?.reauthorizeOwnerApproval || !dispatch.ownerSessionId ||
    typeof digest !== "string"
  ) return "Error: The approval channel is unavailable.";
  if (draft.skill.draftApproval) {
    return JSON.stringify({
      approval: draft.skill.draftApproval,
      _classification: currentTaint(),
    });
  }
  const confirmed = await ctx.getConfirmPrompt()(
    `Approve workspace skill '${skillName}' with SHA-256 ${digest}? Review the exact draft before confirming.`,
  );
  if (!confirmed) return "The owner declined the skill draft approval.";
  if (!applicable() || !await dispatch.reauthorizeOwnerApproval()) {
    return "Error: Owner authorization changed before the skill approval.";
  }
  const receipt = await ctx.skillLoader.approveDraft(
    skillName,
    digest,
    dispatch.ownerSessionId,
    applicable,
  );
  return receipt
    ? JSON.stringify({ approval: receipt, _classification: currentTaint() })
    : "Error: The skill draft changed before approval.";
}
