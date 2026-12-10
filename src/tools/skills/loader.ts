/**
 * Skill discovery and loading.
 *
 * Discovers skills from multiple directories (bundled, managed, workspace),
 * parses SKILL.md frontmatter, and applies priority rules for conflict resolution.
 *
 * @module
 */

import type { SkillCreationReceipt } from "./draft_approvals.ts";
import { createSkillAuthor } from "./author.ts";

import {
  resolveSkillSourceType,
  scanSkillDirectory,
  type Skill,
  type SkillLoader,
  type SkillLoaderOptions,
} from "./discovery/mod.ts";

import {
  inspectExactCreation,
  readExactDraft,
  readExactRevision,
  readProposalSource,
  readWorkspaceSkillText,
  replaceDraftIfCurrent,
  sameProposalSource,
} from "./workspace/mod.ts";

export type {
  Skill,
  SkillCreationProposal,
  SkillDraft,
  SkillDraftRevision,
  SkillLoader,
  SkillLoaderOptions,
} from "./discovery/mod.ts";
export { splitSkillDocuments } from "./discovery/mod.ts";

/** Preserve the loader entry point for callers that select skills by origin. */
export type { SkillSource } from "../../core/types/skills.ts";

/**
 * Create a skill loader that discovers skills from configured directories.
 *
 * Skills are directories containing a SKILL.md file with YAML frontmatter.
 * When multiple directories contain a skill with the same name, the priority
 * order determines which one wins (default: workspace > managed > bundled).
 */
export function createSkillLoader(options: SkillLoaderOptions): SkillLoader {
  const priority = options.priority ?? ["workspace", "managed", "bundled"];
  const dirTypes = options.dirTypes ?? {};
  const approvals = options.draftApprovals;
  if (
    approvals &&
    (!options.directories.includes(approvals.workspace) ||
      resolveSkillSourceType(approvals.workspace, dirTypes) !== "workspace")
  ) {
    throw new Error(
      "Skill approvals require a configured workspace skills path.",
    );
  }

  return {
    ...(approvals && {
      inspectCreation: (name: string) =>
        inspectExactCreation(approvals.workspace, name, approvals.registry),
      async createDraft(
        name: string,
        proposalDigest: string,
        draftDigest: string,
        ownerSessionId: string,
        isCurrentOwner: () => boolean,
      ) {
        const proposal = await inspectExactCreation(
          approvals.workspace,
          name,
          approvals.registry,
        );
        if (
          !proposal || proposal.proposalDigest !== proposalDigest ||
          proposal.draftDigest !== draftDigest || !isCurrentOwner()
        ) return undefined;
        if (proposal.creation) return proposal.creation;
        const author = createSkillAuthor({
          skillsDir: approvals.workspace,
          userCeiling: proposal.input.classificationCeiling,
        });
        let receipt: SkillCreationReceipt | undefined;
        const result = await author.create(proposal.input, () => {
          if (
            !isCurrentOwner() ||
            !sameProposalSource(
              readProposalSource(approvals.workspace, name),
              proposal.source,
            )
          ) return false;
          receipt = approvals.registry.reserveCreation(
            approvals.workspace,
            name,
            proposalDigest,
            draftDigest,
            ownerSessionId,
          );
          return receipt !== undefined;
        });
        return result.ok ? receipt : undefined;
      },
      inspectDraft: (name: string) =>
        readExactDraft(approvals.workspace, name, approvals.registry),
      inspectRevision: (name: string) =>
        readExactRevision(approvals.workspace, name, approvals.registry),
      async stageRevision(
        name: string,
        sourceDigest: string,
        revisionDigest: string,
        isCurrentOwner: () => boolean,
        sourceWithdrawalId?: string,
      ) {
        const revision = await readExactRevision(
          approvals.workspace,
          name,
          approvals.registry,
        );
        return revision?.skill.contentHash === sourceDigest &&
            revision.digest === revisionDigest &&
            revision.sourceApproval.withdrawal?.receiptId ===
              sourceWithdrawalId &&
            replaceDraftIfCurrent(
              approvals.workspace,
              revision,
              approvals.registry,
              isCurrentOwner,
            )
          ? revision
          : undefined;
      },
      async withdrawDraft(
        name: string,
        digest: string,
        approvalReceiptId: string,
        ownerSessionId: string,
        isCurrentOwner: () => boolean,
      ) {
        const workspace = approvals.workspace;
        const draft = await readExactDraft(workspace, name, approvals.registry);
        if (
          !draft || draft.skill.contentHash !== digest ||
          draft.approvals?.get(digest)?.receiptId !== approvalReceiptId ||
          !isCurrentOwner() ||
          readWorkspaceSkillText(workspace, draft.skill.path, "SKILL.md") !==
            draft.content
        ) return;
        return approvals.registry.withdraw(
          workspace,
          name,
          digest,
          approvalReceiptId,
          ownerSessionId,
        );
      },
      async approveDraft(
        name: string,
        digest: string,
        ownerSessionId: string,
        isCurrentOwner: () => boolean,
      ) {
        const draft = await readExactDraft(
          approvals.workspace,
          name,
          approvals.registry,
        );
        if (
          !draft || draft.skill.contentHash !== digest ||
          draft.approvals?.get(digest)?.withdrawal || !isCurrentOwner()
        ) return;
        const approval = approvals.registry.record(
          approvals.workspace,
          name,
          digest,
          ownerSessionId,
        );
        return approval.withdrawal ? undefined : approval;
      },
    }),
    async discover(): Promise<readonly Skill[]> {
      const skillsByName = new Map<string, Skill>();
      for (const dir of options.directories) {
        const source = resolveSkillSourceType(dir, dirTypes);
        await scanSkillDirectory(
          dir,
          source,
          priority,
          skillsByName,
          approvals?.workspace === dir ? approvals.registry : undefined,
        );
      }
      return [...skillsByName.values()];
    },
  };
}
