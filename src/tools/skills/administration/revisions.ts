/**
 * Inspects and stages changes to existing skills.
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

/** Inspect a proposed revision or stage its approved replacement. */
export async function executeRevisionAction(
  ctx: SkillToolContext,
  name: "inspect_skill_revision" | "stage_skill_revision",
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): Promise<string> {
  const owner = dispatch?.isCurrentInteractiveOwner;
  const currentTaint = ctx.getSessionTaint;
  const inspection = name === "inspect_skill_revision";
  if (
    !owner?.() || !currentTaint || !ctx.skillLoader.inspectRevision ||
    !ctx.skillScanner
  ) {
    return "Error: Skill revision requires the active owner session and a configured workspace.";
  }
  const {
    skill_name: skillName,
    source_digest: source,
    revision_digest: digest,
    source_withdrawal_id: withdrawal,
  } = input;
  if (
    !validSkillSelector(skillName) ||
    Object.keys(input).some((key) =>
      key !== "skill_name" &&
      (inspection ||
        (key !== "source_digest" && key !== "revision_digest" &&
          key !== "source_withdrawal_id"))
    ) ||
    (!inspection &&
      (typeof source !== "string" || !/^[a-f0-9]{64}$/.test(source) ||
        typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))) ||
    (withdrawal !== undefined &&
      (typeof withdrawal !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(withdrawal)))
  ) return "Error: Select an exact skill and both reviewed digests.";
  const revision = await ctx.skillLoader.inspectRevision(skillName);
  if (
    !revision ||
    (!inspection &&
      (revision.skill.contentHash !== source || revision.digest !== digest ||
        revision.sourceApproval.withdrawal?.receiptId !== withdrawal))
  ) {
    return "Error: The approved source or proposed skill revision is unavailable.";
  }
  const applicable = () =>
    owner() &&
    !enforceSkillClassificationCeiling(currentTaint(), revision.skill);
  if (!applicable()) {
    return "Error: Skill revision is outside the active owner scope.";
  }
  const scan = await scanSkillPackage(ctx.skillScanner, revision.content);
  if (!applicable()) {
    return "Error: Skill revision is outside the active owner scope.";
  }
  if (inspection) {
    return JSON.stringify({
      skill_name: skillName,
      source_approval: revision.sourceApproval,
      source_digest: revision.skill.contentHash,
      ...(revision.sourceApproval.withdrawal && {
        source_withdrawal_id: revision.sourceApproval.withdrawal.receiptId,
      }),
      revision_digest: revision.digest,
      reviewable: scan.ok,
      ...(scan.ok &&
        {
          content: fenceExternalMetadata(
            revision.content,
            "workspace-skill-revision",
          ),
        }),
      _classification: currentTaint(),
    });
  }
  if (!scan.ok) {
    return "Error: The revision was blocked by the skill security scanner.";
  }
  if (
    !ctx.getConfirmPrompt || !ctx.skillLoader.stageRevision ||
    !dispatch?.reauthorizeOwnerApproval || typeof source !== "string" ||
    typeof digest !== "string"
  ) return "Error: The confirmation channel is unavailable.";
  const confirmed = await ctx.getConfirmPrompt()(
    `Stage a pending revision for workspace skill '${skillName}'? Approved SHA-256 ${source}. Proposed SHA-256 ${digest}.` +
      (typeof withdrawal === "string"
        ? ` Source withdrawal ${withdrawal}.`
        : ""),
  );
  if (!confirmed) return "The owner declined the skill revision.";
  if (!applicable() || !await dispatch.reauthorizeOwnerApproval()) {
    return "Error: Owner authorization changed before staging.";
  }
  const staged = await ctx.skillLoader.stageRevision(
    skillName,
    source,
    digest,
    applicable,
    typeof withdrawal === "string" ? withdrawal : undefined,
  );
  return staged
    ? JSON.stringify({
      skill_name: skillName,
      source_approval: staged.sourceApproval,
      revision_digest: staged.digest,
      status: "PENDING_APPROVAL",
      _classification: currentTaint(),
    })
    : "Error: The skill or proposed revision changed before staging.";
}
