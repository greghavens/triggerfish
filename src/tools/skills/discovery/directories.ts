/**
 * Reads skill metadata and selects approved skills by source priority.
 *
 * @module
 */

import { join } from "@std/path";
import {
  isRealPathWithinJail,
  resolveWithinJail,
} from "../../../core/security/path_jail.ts";
import { sanitizePathForPrompt } from "../../../core/security/path_sanitization.ts";
import { createLogger } from "../../../core/logger/logger.ts";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import {
  type ClassificationLevel,
  parseClassification,
} from "../../../core/types/classification.ts";

import type { SkillSource } from "../../../core/types/skills.ts";
import { computeSkillHash } from "../integrity.ts";
import type {
  SkillDraftApprovals,
  SkillDraftReceipt,
} from "../draft_approvals.ts";
import { parseSkillReferences } from "../reference_documents.ts";

import type { Skill } from "./types.ts";

const log = createLogger("skills");

export const frontmatterPattern = /^---\n([\s\S]*?)(?:\n---|\n\.\.\.)(?=\n|$)/;

/** Raw frontmatter shape parsed from SKILL.md. */
interface SkillFrontmatter {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly classification_ceiling?: string;
  readonly requires_tools?: readonly string[];
  readonly network_domains?: readonly string[];
  readonly status?: string;
  readonly files?: unknown;
}

/** Read package documents separately from the instructions passed to an agent. */
export function splitSkillDocuments(content: string) {
  const header = frontmatterPattern.exec(content)?.[0];
  const meta = parseFrontmatter(content);
  if (!header || !meta || !Object.hasOwn(meta, "files")) {
    return { instructions: content, files: [] };
  }
  const { files, ...instructions } = meta;
  return {
    instructions: `---\n${stringifyYaml(instructions).trimEnd()}\n---${
      content.slice(header.length)
    }`,
    files: parseSkillReferences(files),
  };
}

/**
 * Parse SKILL.md content into frontmatter and body.
 *
 * Expects YAML frontmatter delimited by `---` at the top of the file.
 */
export function parseFrontmatter(content: string): SkillFrontmatter | null {
  const match = frontmatterPattern.exec(content);
  if (!match) return null;
  try {
    return parseYaml(match[1]) as SkillFrontmatter;
  } catch {
    log.debug("Skill frontmatter YAML parse failed");
    return null;
  }
}

/** Determine source type for a directory from the type map. */
export function resolveSkillSourceType(
  dir: string,
  dirTypes: Readonly<Record<string, SkillSource>>,
): SkillSource {
  return dirTypes[dir] ?? "bundled";
}

/** Compute priority index (lower = higher priority). */
function computeSkillPriority(
  source: SkillSource,
  priority: readonly SkillSource[],
): number {
  const idx = priority.indexOf(source);
  return idx >= 0 ? idx : priority.length;
}

/** Build a Skill from parsed frontmatter. Returns null if frontmatter is invalid. */
export function buildSkillFromFrontmatter(
  frontmatter: SkillFrontmatter | null,
  skillDir: string,
  source: SkillSource,
  contentHash: string,
): Skill | null {
  if (
    !frontmatter || typeof frontmatter.name !== "string" || !frontmatter.name
  ) return null;

  const classResult = parseClassification(
    frontmatter.classification_ceiling ?? "PUBLIC",
  );
  const ceiling: ClassificationLevel = classResult.ok
    ? classResult.value
    : "PUBLIC";

  return {
    name: frontmatter.name,
    version: frontmatter.version ?? "0.0.0",
    description: frontmatter.description ?? "",
    classificationCeiling: ceiling,
    requiresTools: frontmatter.requires_tools ?? null,
    networkDomains: frontmatter.network_domains ?? null,
    path: skillDir,
    source,
    contentHash,
  };
}

/** Scan a single directory for skills and merge into the map by priority. */
export async function scanSkillDirectory(
  dir: string,
  source: SkillSource,
  priority: readonly SkillSource[],
  skillsByName: Map<string, Skill>,
  registry?: SkillDraftApprovals,
): Promise<void> {
  try {
    const approvals = registry?.list(dir);
    for await (const entry of Deno.readDir(dir)) {
      if (
        !entry.isDirectory || entry.isSymlink ||
        (source === "workspace" && entry.name === ".proposals")
      ) continue;
      const sanitizedName = sanitizePathForPrompt(entry.name);
      if (sanitizedName.length === 0) {
        log.warn("Skill directory name rejected: empty after sanitization", {
          dir,
          originalName: entry.name,
          source,
        });
        continue;
      }
      const jailResult = resolveWithinJail(dir, sanitizedName);
      if (!jailResult.ok) continue;
      const skillDir = jailResult.value;
      let content: string;
      try {
        content = await Deno.readTextFile(join(skillDir, "SKILL.md"));
      } catch (err) {
        log.debug("Skill SKILL.md read failed, skipping directory", {
          skillDir,
          err,
        });
        continue;
      }
      const frontmatter = parseFrontmatter(content);
      if (!frontmatter || frontmatter.status === "REJECTED") continue;
      const contentHash = await computeSkillHash(content);
      const receipts = approvals?.get(sanitizedName);
      let draftApproval: SkillDraftReceipt | undefined;
      if (frontmatter.status === "PENDING_APPROVAL" || receipts) {
        draftApproval = receipts?.get(contentHash);
        if (
          !draftApproval || draftApproval.withdrawal ||
          entry.name !== sanitizedName ||
          frontmatter.name !== sanitizedName ||
          frontmatter.status !== "PENDING_APPROVAL" ||
          !(await Deno.lstat(join(skillDir, "SKILL.md"))).isFile ||
          !isRealPathWithinJail(join(skillDir, "SKILL.md"), dir)
        ) continue;
      }
      const candidate = buildSkillFromFrontmatter(
        frontmatter,
        skillDir,
        source,
        contentHash,
      );
      if (!candidate) continue;
      const skill = draftApproval ? { ...candidate, draftApproval } : candidate;
      const existing = skillsByName.get(skill.name);
      const shouldReplace = !existing ||
        computeSkillPriority(source, priority) <
          computeSkillPriority(existing.source, priority);
      if (shouldReplace) skillsByName.set(skill.name, skill);
    }
  } catch (err) {
    log.debug("Skill directory not readable, skipping", { dir, source, err });
  }
}
