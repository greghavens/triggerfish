/**
 * Contracts for skill discovery, draft review, and workspace approval.
 *
 * @module
 */

import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { SkillSource } from "../../../core/types/skills.ts";
import type {
  SkillCreationReceipt,
  SkillDraftApprovals,
  SkillDraftReceipt,
  SkillWithdrawalReceipt,
} from "../draft_approvals.ts";
import type { SkillCreateOptions } from "../author.ts";

/** Parsed skill definition from SKILL.md frontmatter. */
export interface Skill {
  /** Skill name from frontmatter. */
  readonly name: string;
  /** Skill version (semver, defaults to "0.0.0" if not specified). */
  readonly version: string;
  /** Skill description. */
  readonly description: string;
  /** Maximum classification level this skill can access. */
  readonly classificationCeiling: ClassificationLevel;
  /**
   * Tools required by this skill.
   * null = not declared (unrestricted). [] = declared empty (no tool access).
   */
  readonly requiresTools: readonly string[] | null;
  /**
   * Network domains this skill needs access to.
   * null = not declared (unrestricted). [] = declared empty (no network access).
   */
  readonly networkDomains: readonly string[] | null;
  /** Filesystem path to the skill directory. */
  readonly path: string;
  /** Source type (bundled, managed, workspace). */
  readonly source: SkillSource;
  /** SHA-256 hex digest of SKILL.md content computed at discovery time. */
  readonly contentHash: string;
  /** Durable owner receipt for an entry authored as a pending draft. */
  readonly draftApproval?: SkillDraftReceipt;
}

export interface SkillDraft {
  readonly skill: Skill;
  readonly content: string;
  readonly approvals: ReadonlyMap<string, SkillDraftReceipt> | undefined;
}

export interface SkillDraftRevision {
  readonly skill: Skill;
  readonly sourceApproval: SkillDraftReceipt;
  readonly sourceContent: string;
  readonly replacementBody?: string;
  readonly replacementDescription?: string;
  readonly replacementReferences?: string;
  readonly content: string;
  readonly digest: string;
}

export interface SkillCreationProposal {
  readonly input: SkillCreateOptions;
  readonly source: string | Uint8Array<ArrayBuffer>;
  readonly markdown: string;
  readonly proposalDigest: string;
  readonly draftDigest: string;
  readonly creation?: SkillCreationReceipt;
}

/** Options for creating a skill loader. */
export interface SkillLoaderOptions {
  /** Directories to scan for skills. */
  readonly directories: readonly string[];
  /** Priority order for conflict resolution (first = highest priority). */
  readonly priority?: readonly SkillSource[];
  /** Map of directory path to source type. */
  readonly dirTypes?: Readonly<Record<string, SkillSource>>;
  readonly draftApprovals?: {
    readonly workspace: string;
    readonly registry: SkillDraftApprovals;
  };
}

/** Skill loader interface for discovering and loading skills. */
export interface SkillLoader {
  /** Discover all skills from configured directories. */
  discover(): Promise<readonly Skill[]>;
  readonly inspectCreation?: (
    name: string,
  ) => Promise<SkillCreationProposal | undefined>;
  readonly createDraft?: (
    name: string,
    proposalDigest: string,
    draftDigest: string,
    ownerSessionId: string,
    isCurrentOwner: () => boolean,
  ) => Promise<SkillCreationReceipt | undefined>;
  readonly inspectDraft?: (name: string) => Promise<SkillDraft | undefined>;
  readonly inspectRevision?: (
    name: string,
  ) => Promise<SkillDraftRevision | undefined>;
  readonly stageRevision?: (
    name: string,
    sourceDigest: string,
    revisionDigest: string,
    isCurrentOwner: () => boolean,
    sourceWithdrawalId?: string,
  ) => Promise<SkillDraftRevision | undefined>;
  readonly withdrawDraft?: (
    name: string,
    digest: string,
    approvalReceiptId: string,
    ownerSessionId: string,
    isCurrentOwner: () => boolean,
  ) => Promise<SkillWithdrawalReceipt | undefined>;
  readonly approveDraft?: (
    name: string,
    digest: string,
    ownerSessionId: string,
    isCurrentOwner: () => boolean,
  ) => Promise<SkillDraftReceipt | undefined>;
}
