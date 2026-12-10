/**
 * Reads skill drafts and applies revisions to the exact approved source.
 *
 * @module
 */

import { join } from "@std/path";
import { isDeepStrictEqual } from "node:util";
import { stringify as stringifyYaml } from "@std/yaml";
import { redactCredentialText } from "../../../core/logger/redactor.ts";
import { parseClassification } from "../../../core/types/classification.ts";
import { computeSkillHash } from "../integrity.ts";
import { enforceSkillName } from "../registry_types.ts";
import type { SkillDraftApprovals } from "../draft_approvals.ts";
import { parseSkillReferences } from "../reference_documents.ts";

import {
  buildSkillFromFrontmatter,
  frontmatterPattern,
  parseFrontmatter,
  type SkillDraft,
  type SkillDraftRevision,
} from "../discovery/mod.ts";
import {
  existingPath,
  maxDraftBytes,
  readWorkspaceSkillText,
  referenceRevisionFile,
} from "./source.ts";

function optionalTextArray(value: unknown): boolean {
  return value === undefined ||
    Array.isArray(value) && value.every((item) => typeof item === "string");
}

export async function readExactDraft(
  workspace: string,
  name: string,
  registry: SkillDraftApprovals,
): Promise<SkillDraft | undefined> {
  if (name.length > 128 || !enforceSkillName(name).ok) return undefined;
  const path = join(workspace, name);
  const content = readWorkspaceSkillText(workspace, path, "SKILL.md");
  if (content === undefined) return undefined;
  const frontmatter = parseFrontmatter(content);
  if (
    frontmatter?.status !== "PENDING_APPROVAL" || frontmatter.name !== name ||
    !parseClassification(frontmatter.classification_ceiling ?? "PUBLIC").ok ||
    !optionalTextArray(frontmatter.requires_tools) ||
    !optionalTextArray(frontmatter.network_domains)
  ) return undefined;
  const digest = await computeSkillHash(content);
  const skill = buildSkillFromFrontmatter(
    frontmatter,
    path,
    "workspace",
    digest,
  );
  if (!skill) return undefined;
  const approvals = registry.list(workspace).get(name);
  const draftApproval = approvals?.get(digest);
  return {
    skill: draftApproval && !draftApproval.withdrawal
      ? { ...skill, draftApproval }
      : skill,
    content,
    approvals,
  };
}

/** A fixed local text file may revise only the descriptive frontmatter. */
function withRevisedDescription(frontmatter: string, source: string) {
  const description = source.trim();
  if (
    !description || description.length > 512 ||
    /[\p{Cc}\p{Cf}]/u.test(description) ||
    redactCredentialText(description) !== description
  ) return;
  const before = parseFrontmatter(frontmatter);
  const selector = /^description:[^\n]*(?:\n[ \t][^\n]*)*/m;
  if (
    !before || typeof before.description !== "string" ||
    !selector.test(frontmatter)
  ) {
    return;
  }
  const replacement = stringifyYaml({ description }).trimEnd();
  const updated = frontmatter.replace(selector, () => replacement);
  return isDeepStrictEqual(parseFrontmatter(updated), {
      ...before,
      description,
    })
    ? updated
    : undefined;
}

export async function readExactRevision(
  workspace: string,
  name: string,
  registry: SkillDraftApprovals,
): Promise<SkillDraftRevision | undefined> {
  const draft = await readExactDraft(workspace, name, registry);
  if (!draft) return;
  const sourceApproval = draft.approvals?.get(draft.skill.contentHash);
  if (!sourceApproval) return;
  const replacementBody = readWorkspaceSkillText(
    workspace,
    draft.skill.path,
    "SKILL.revision.md",
  );
  const replacementDescription = readWorkspaceSkillText(
    workspace,
    draft.skill.path,
    "SKILL.revision.description",
  );
  const replacementReferences = readWorkspaceSkillText(
    workspace,
    draft.skill.path,
    referenceRevisionFile,
  );
  if (
    (replacementBody !== undefined && !replacementBody.trim()) ||
    (replacementBody === undefined &&
      existingPath(join(draft.skill.path, "SKILL.revision.md"))) ||
    (replacementDescription === undefined &&
      existingPath(join(draft.skill.path, "SKILL.revision.description"))) ||
    (replacementReferences === undefined &&
      existingPath(join(draft.skill.path, referenceRevisionFile))) ||
    (replacementBody === undefined && replacementDescription === undefined &&
      replacementReferences === undefined)
  ) return;
  const frontmatter = frontmatterPattern.exec(draft.content)?.[0];
  if (!frontmatter) return;
  let revised = replacementDescription === undefined
    ? frontmatter
    : withRevisedDescription(frontmatter, replacementDescription);
  if (!revised) return;
  if (replacementReferences !== undefined) {
    try {
      const references = parseSkillReferences(
        JSON.parse(replacementReferences),
      );
      const metadata = parseFrontmatter(revised);
      if (!references || !metadata) return;
      const { files: _, ...rest } = metadata;
      const expected = references.length === 0
        ? rest
        : { ...rest, files: references };
      revised = `---\n${stringifyYaml(expected).trimEnd()}\n---`;
      if (!isDeepStrictEqual(parseFrontmatter(revised), expected)) return;
    } catch {
      return;
    }
  }
  const content = revised + "\n" +
    (replacementBody ?? draft.content.slice(frontmatter.length + 1));
  if (content === draft.content) return;
  if (new TextEncoder().encode(content).length > maxDraftBytes) {
    return undefined;
  }
  const digest = await computeSkillHash(content);
  if (draft.approvals?.has(digest)) return undefined;
  return {
    skill: draft.skill,
    sourceApproval,
    sourceContent: draft.content,
    replacementBody,
    replacementDescription,
    replacementReferences,
    content,
    digest,
  };
}

export function replaceDraftIfCurrent(
  workspace: string,
  revision: SkillDraftRevision,
  registry: SkillDraftApprovals,
  isCurrentOwner: () => boolean,
): boolean {
  const path = revision.skill.path;
  const current = () => {
    if (!isCurrentOwner()) return false;
    const approvals = registry.list(workspace).get(revision.skill.name);
    const active = approvals?.get(revision.skill.contentHash);
    return active?.receiptId === revision.sourceApproval.receiptId &&
      active.withdrawal?.receiptId ===
        revision.sourceApproval.withdrawal?.receiptId &&
      !approvals?.has(revision.digest) &&
      readWorkspaceSkillText(workspace, path, "SKILL.md") ===
        revision.sourceContent &&
      (revision.replacementBody === undefined
        ? !existingPath(join(path, "SKILL.revision.md"))
        : readWorkspaceSkillText(workspace, path, "SKILL.revision.md") ===
          revision.replacementBody) &&
      (revision.replacementDescription === undefined
        ? !existingPath(join(path, "SKILL.revision.description"))
        : readWorkspaceSkillText(
          workspace,
          path,
          "SKILL.revision.description",
        ) ===
          revision.replacementDescription) &&
      (revision.replacementReferences === undefined
        ? !existingPath(join(path, referenceRevisionFile))
        : readWorkspaceSkillText(
          workspace,
          path,
          referenceRevisionFile,
        ) === revision.replacementReferences);
  };
  if (!current()) return false;
  const target = join(path, "SKILL.md");
  const mode = Deno.lstatSync(target).mode;
  const staged = Deno.makeTempFileSync({ dir: path, prefix: ".skill-draft-" });
  try {
    Deno.writeTextFileSync(staged, revision.content);
    if (mode !== null) Deno.chmodSync(staged, mode & 0o777);
    if (!current()) return false;
    Deno.renameSync(staged, target);
    return true;
  } finally {
    try {
      Deno.removeSync(staged);
    } catch {
      // Preserve the staging outcome if temporary-file cleanup fails.
    }
  }
}
