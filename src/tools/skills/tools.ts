/**
 * Skill tools — LLM-callable operations for reading skills.
 *
 * Provides the `read_skill` tool which reads SKILL.md content from
 * bundled or user-provided skills. Enforces security checks at
 * activation time:
 * 1. Classification ceiling — session taint must not exceed skill ceiling
 * 2. Content integrity — SHA-256 hash verified for non-bundled skills
 * 3. Scanner — content scanned for injection patterns
 * 4. Context tracking — active skill set for tool/domain enforcement
 *
 * @module
 */

import { join } from "@std/path";
import type { ToolExecutionContext } from "../../core/types/tool.ts";
import { type Skill, splitSkillDocuments } from "./loader.ts";
import { validSkillReferencePath } from "./reference_documents.ts";
import { enforceSkillClassificationCeiling } from "./enforcer.ts";
import { computeSkillHash, verifySkillIntegrity } from "./integrity.ts";
import { createLogger } from "../../core/logger/logger.ts";
import { fenceExternalMetadata } from "../../core/security/prompt_fencing.ts";

import {
  executeListSkills,
  executeSkillUsage,
  executeSkillVisibility,
  executeUnavailableSkillRequests,
  scanSkillPackage,
  type SkillToolContext,
  type SkillType,
  skillType,
  validSkillSelector,
} from "./operations/mod.ts";

import {
  executeCreationAction,
  executeDraftAction,
  executeRevisionAction,
} from "./administration/mod.ts";

export type {
  SkillHistoryRun,
  SkillToolContext,
  SkillType,
} from "./operations/mod.ts";
export {
  buildSkillAdministrationToolDefinitions,
  buildSkillToolDefinitions,
  getSkillToolDefinitions,
} from "./operations/mod.ts";

const log = createLogger("skill-tools");

function missingSkillResponse(
  ctx: SkillToolContext,
  skills: readonly Skill[],
  type: SkillType,
  trimmedName: string,
): string {
  const taint = ctx.getSessionTaint?.();
  const available = skills
    .filter((candidate) =>
      skillType(candidate.source) === type &&
      (taint === undefined ||
        !enforceSkillClassificationCeiling(taint, candidate))
    )
    .map((s) => s.name)
    .sort()
    .join(", ");
  return JSON.stringify({
    found: false,
    skill_name: trimmedName,
    type,
    available: available || "(none)",
  });
}

function activationCeilingError(
  ctx: SkillToolContext,
  skill: Skill,
): string | undefined {
  if (ctx.getSessionTaint) {
    const taint = ctx.getSessionTaint();
    const ceilingError = enforceSkillClassificationCeiling(taint, skill);
    if (ceilingError) {
      log.warn("Skill activation blocked by classification ceiling", {
        operation: "readSkillCeilingCheck",
        skillName: skill.name,
        sessionTaint: taint,
        skillCeiling: skill.classificationCeiling,
      });
      return `Error: ${ceilingError}`;
    }
  }
}

function activatedSkillResponse(
  skill: Skill,
  type: SkillType,
  instructions: string,
): string {
  return JSON.stringify({
    found: true,
    skill_name: skill.name,
    type,
    source: skill.source,
    classification_ceiling: skill.classificationCeiling,
    ...(skill.draftApproval &&
      { approval_receipt_id: skill.draftApproval.receiptId }),
    requires_tools: skill.requiresTools,
    network_domains: skill.networkDomains,
    content: instructions,
  });
}

/**
 * Create a tool executor for skill reading operations.
 *
 * Returns null for unknown tool names (allowing chaining with other executors).
 *
 * When optional security context is provided (skillContextTracker, getSessionTaint,
 * skillScanner), enforces classification ceiling, content integrity, and
 * scanner checks before activation.
 *
 * @param ctx - Context containing the skill loader and optional security wiring
 */
export function createSkillToolExecutor(
  ctx: SkillToolContext,
): (
  name: string,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
) => Promise<string | null> {
  return async (
    name: string,
    input: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string | null> => {
    switch (name) {
      case "inspect_skill_creation":
      case "create_skill":
        return await executeCreationAction(ctx, name, input, context);
      case "inspect_skill_revision":
      case "stage_skill_revision":
        return await executeRevisionAction(ctx, name, input, context);
      case "inspect_skill_draft":
      case "approve_skill":
      case "withdraw_skill":
        return await executeDraftAction(ctx, name, input, context);
      case "list_skills":
        return await executeListSkills(ctx, input, context);
      case "list_skill_usage":
        return await executeSkillUsage(ctx, input, context);
      case "list_unavailable_skill_requests":
        return await executeUnavailableSkillRequests(ctx, input, context);
      case "list_skill_visibility":
        return executeSkillVisibility(ctx, input, context);
      case "read_skill":
      case "inspect_skill_document":
        break;
      default:
        return null;
    }

    const inspecting = name === "inspect_skill_document";
    const isCurrentOwner = context?.isCurrentInteractiveOwner;
    if (inspecting && (!isCurrentOwner?.() || !ctx.getSessionTaint)) {
      return "Error: Skill inspection requires the active owner session.";
    }

    const type = input.type;
    const skillName = input.skill_name;
    const requestedFile = inspecting ? input.file : undefined;
    if (
      requestedFile !== undefined && !validSkillReferencePath(requestedFile)
    ) {
      return "Error: Invalid skill reference path.";
    }

    if (
      typeof type !== "string" ||
      (type !== "BUNDLED" && type !== "USER_PROVIDED")
    ) {
      return "Error: read_skill requires 'type' to be BUNDLED or USER_PROVIDED.";
    }

    if (typeof skillName !== "string" || skillName.trim().length === 0) {
      return "Error: read_skill requires a non-empty 'skill_name' argument.";
    }

    const trimmedName = skillName.trim();
    if (inspecting && !validSkillSelector(trimmedName)) {
      return "Error: Invalid skill name.";
    }
    const skills = await ctx.skillLoader.discover();
    if (inspecting && !isCurrentOwner?.()) {
      return "Error: The owner session is no longer active.";
    }

    const skill = skills.find(
      (candidate) =>
        candidate.name === trimmedName && skillType(candidate.source) === type,
    );
    if (!skill) return missingSkillResponse(ctx, skills, type, trimmedName);
    const ceilingError = activationCeilingError(ctx, skill);
    if (ceilingError) return ceilingError;

    // Read the SKILL.md content from disk
    const skillMdPath = join(skill.path, "SKILL.md");
    let content: string;
    try {
      content = await Deno.readTextFile(skillMdPath);
    } catch (err) {
      return `Error: Failed to read skill "${trimmedName}": ${
        err instanceof Error ? err.message : String(err)
      }`;
    }

    // Verify the content still matches the entry selected at discovery.
    const currentHash = await computeSkillHash(content);
    if (skill.contentHash !== currentHash) {
      return "Error: The skill changed during activation. Retry discovery.";
    }
    if (skill.source !== "bundled") {
      const integrityOk = await verifySkillIntegrity(skill.path, currentHash);
      if (integrityOk === false) {
        log.warn("Skill content integrity check failed", {
          operation: "readSkillIntegrityCheck",
          skillName: skill.name,
          skillPath: skill.path,
        });
        return `Error: Skill "${skill.name}" content has been tampered. Reinstall from The Reef.`;
      }
    }

    // Scanner check at activation time
    if (ctx.skillScanner) {
      const scanResult = await scanSkillPackage(ctx.skillScanner, content);
      if (!scanResult.ok) {
        log.warn("Skill activation blocked by scanner", {
          operation: "readSkillScannerCheck",
          skillName: skill.name,
          warnings: scanResult.warnings,
        });
        return `Error: Skill "${skill.name}" failed security scan: ${
          scanResult.warnings.join("; ")
        }`;
      }
    }

    const documents = splitSkillDocuments(content);
    const approvedFiles = skill.draftApproval && ctx.skillScanner
      ? documents.files ?? []
      : [];
    const reference = approvedFiles.find(({ path }) => path === requestedFile);
    if (requestedFile !== undefined && !reference) {
      return "Error: The approved skill reference is unavailable.";
    }
    const referenceDigest = reference
      ? await computeSkillHash(reference.content)
      : undefined;
    if (skill.draftApproval) {
      const current = await ctx.skillLoader.inspectDraft?.(skill.name);
      if (
        current?.skill.draftApproval?.receiptId !==
          skill.draftApproval.receiptId
      ) return "Error: The skill approval changed during activation.";
    }

    if (inspecting) {
      if (!isCurrentOwner?.() || !ctx.getSessionTaint) {
        return "Error: The owner session is no longer active.";
      }
      const taint = ctx.getSessionTaint();
      const ceilingError = enforceSkillClassificationCeiling(taint, skill);
      if (ceilingError) return `Error: ${ceilingError}`;
      return JSON.stringify({
        found: true,
        skill_name: skill.name,
        source: skill.source,
        file: reference?.path ?? "SKILL.md",
        digest: currentHash,
        ...(referenceDigest && { file_digest: referenceDigest }),
        ...(approvedFiles.length && {
          files: approvedFiles.map(({ path }) => path),
          approval_receipt_id: skill.draftApproval?.receiptId,
        }),
        content: fenceExternalMetadata(
          reference?.content ?? documents.instructions,
          "skill-document",
        ),
        _classification: taint,
      });
    }

    ctx.skillContextTracker?.setActive(skill);
    return activatedSkillResponse(skill, type, documents.instructions);
  };
}
