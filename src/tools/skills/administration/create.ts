/**
 * Inspects and applies proposals for new skills.
 *
 * @module
 */

import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { canFlowTo } from "../../../core/types/classification.ts";

import {
  scanSkillPackage,
  type SkillToolContext,
  validSkillSelector,
} from "../operations/mod.ts";

/** Inspect or create a proposed skill after checking the active owner. */
export async function executeCreationAction(
  ctx: SkillToolContext,
  name: "inspect_skill_creation" | "create_skill",
  input: Record<string, unknown>,
  dispatch?: ToolExecutionContext,
): Promise<string> {
  const owner = dispatch?.isCurrentInteractiveOwner;
  const currentTaint = ctx.getSessionTaint;
  const inspection = name === "inspect_skill_creation";
  if (
    !owner?.() || !currentTaint || !ctx.skillLoader.inspectCreation ||
    !ctx.skillScanner
  ) {
    return "Error: Skill creation requires the active owner session and a configured workspace.";
  }
  const {
    skill_name: skillName,
    proposal_digest: source,
    draft_digest: digest,
  } = input;
  if (
    !validSkillSelector(skillName) ||
    Object.keys(input).some((key) =>
      key !== "skill_name" &&
      (inspection || (key !== "proposal_digest" && key !== "draft_digest"))
    ) ||
    (!inspection &&
      (typeof source !== "string" || !/^[a-f0-9]{64}$/.test(source) ||
        typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)))
  ) {
    return "Error: Select an exact skill and the reviewed proposal and draft digests.";
  }
  const proposal = await ctx.skillLoader.inspectCreation(skillName);
  if (
    !proposal ||
    (!inspection &&
      (proposal.proposalDigest !== source || proposal.draftDigest !== digest))
  ) {
    return "Error: The reviewed proposal or destination is unavailable.";
  }
  const applicable = () =>
    owner() &&
    canFlowTo(currentTaint(), proposal.input.classificationCeiling);
  if (!applicable()) {
    return "Error: The proposed skill is outside the active owner scope.";
  }
  const scan = await scanSkillPackage(ctx.skillScanner, proposal.markdown);
  if (!applicable()) {
    return "Error: The proposed skill is outside the active owner scope.";
  }
  if (inspection) {
    return JSON.stringify({
      skill_name: skillName,
      proposal_digest: proposal.proposalDigest,
      draft_digest: proposal.draftDigest,
      classification_ceiling: proposal.input.classificationCeiling,
      reviewable: scan.ok,
      creation: proposal.creation ?? null,
      _classification: currentTaint(),
    });
  }
  if (!scan.ok) {
    return "Error: The proposal was blocked by the skill security scanner.";
  }
  if (
    !ctx.getConfirmPrompt || !ctx.skillLoader.createDraft ||
    !dispatch?.reauthorizeOwnerApproval || !dispatch.ownerSessionId ||
    typeof source !== "string" || typeof digest !== "string"
  ) return "Error: The confirmation channel is unavailable.";
  if (proposal.creation) {
    return JSON.stringify({
      creation: proposal.creation,
      initial_status: "PENDING_APPROVAL",
      _classification: currentTaint(),
    });
  }
  const confirmed = await ctx.getConfirmPrompt()(
    `Create pending workspace skill '${skillName}' with ceiling ${proposal.input.classificationCeiling}? Proposal SHA-256 ${source}. Draft SHA-256 ${digest}.`,
  );
  if (!confirmed) return "The owner declined the skill creation.";
  if (!applicable() || !await dispatch.reauthorizeOwnerApproval()) {
    return "Error: Owner authorization changed before creation.";
  }
  const created = await ctx.skillLoader.createDraft(
    skillName,
    source,
    digest,
    dispatch.ownerSessionId,
    applicable,
  );
  return created
    ? JSON.stringify({
      creation: created,
      initial_status: "PENDING_APPROVAL",
      _classification: currentTaint(),
    })
    : "Error: The proposal or destination changed before creation.";
}
