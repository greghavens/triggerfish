/**
 * Validates skill creation proposals and matches previously recorded receipts.
 *
 * @module
 */

import { join } from "@std/path";
import { isRealPathWithinJail } from "../../../core/security/path_jail.ts";
import { parseClassification } from "../../../core/types/classification.ts";
import { computeSkillBytesHash, computeSkillHash } from "../integrity.ts";
import { enforceSkillName } from "../registry_types.ts";
import type {
  SkillCreationReceipt,
  SkillDraftApprovals,
} from "../draft_approvals.ts";
import {
  buildPendingSkillMarkdown,
  type SkillCreateOptions,
} from "../author.ts";
import { parseSkillReferences } from "../reference_documents.ts";
import { maxSkillZipBytes, readSkillZip } from "../skill_zip.ts";

import {
  frontmatterPattern,
  parseFrontmatter,
  type SkillCreationProposal,
} from "../discovery/mod.ts";
import {
  existingPath,
  maxDraftBytes,
  readWorkspaceSkillText,
} from "./source.ts";

export function readProposalSource(
  workspace: string,
  name: string,
): SkillCreationProposal["source"] | undefined {
  // The selector is a skill name. The caller cannot nominate a filesystem path.
  if (name.length > 128 || !enforceSkillName(name).ok) return;
  const proposals = join(workspace, ".proposals");
  const markdown = join(proposals, `${name}.md`);
  const archive = join(proposals, `${name}.zip`);
  try {
    const isArchive = existingPath(archive);
    if (isArchive && existingPath(markdown)) return;
    const path = isArchive ? archive : markdown;
    const limit = isArchive ? maxSkillZipBytes : maxDraftBytes;
    const file = Deno.lstatSync(path);
    if (
      !Deno.lstatSync(workspace).isDirectory ||
      !Deno.lstatSync(proposals).isDirectory || !file.isFile ||
      file.size > limit || !isRealPathWithinJail(path, workspace)
    ) return;
    if (isArchive) {
      using opened = Deno.openSync(path, { read: true });
      const bytes = new Uint8Array(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = opened.readSync(bytes.subarray(length));
        if (count === null) break;
        length += count;
      }
      return length <= limit ? bytes.subarray(0, length) : undefined;
    }
    const content = Deno.readTextFileSync(path);
    return new TextEncoder().encode(content).length <= maxDraftBytes
      ? content
      : undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

export function sameProposalSource(
  a: SkillCreationProposal["source"] | undefined,
  b: SkillCreationProposal["source"],
): boolean {
  return typeof b === "string"
    ? a === b
    : a instanceof Uint8Array && a.length === b.length &&
      a.every((byte, index) => byte === b[index]);
}

function boundedSelectors(
  value: unknown,
  matches: (value: string) => boolean,
): value is readonly string[] | undefined {
  return value === undefined || Array.isArray(value) && value.length <= 32 &&
      value.every((item) => typeof item === "string" && matches(item));
}

function parseCreationOptions(
  name: string,
  source: string,
): SkillCreateOptions | undefined {
  const header = frontmatterPattern.exec(source)?.[0];
  const meta = parseFrontmatter(source);
  if (
    !header || !meta || typeof meta !== "object" || Array.isArray(meta) ||
    Object.keys(meta).some((key) =>
      ![
        "name",
        "description",
        "classification_ceiling",
        "requires_tools",
        "network_domains",
        "files",
      ].includes(key)
    ) ||
    meta.name !== name || typeof meta.description !== "string" ||
    !meta.description.trim() || meta.description.length > 512 ||
    typeof meta.classification_ceiling !== "string" ||
    !boundedSelectors(
      meta.requires_tools,
      (tool) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(tool),
    ) ||
    !boundedSelectors(
      meta.network_domains,
      (domain) =>
        domain.length <= 253 &&
        domain.split(".").every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)
        ),
    )
  ) return;
  const ceiling = parseClassification(meta.classification_ceiling);
  const content = source.slice(header.length + 1);
  const files = meta.files === undefined
    ? undefined
    : parseSkillReferences(meta.files);
  if (!ceiling.ok || !content.trim() || (meta.files !== undefined && !files)) {
    return;
  }
  return {
    name,
    description: meta.description,
    classificationCeiling: ceiling.value,
    requiresTools: meta.requires_tools,
    networkDomains: meta.network_domains,
    content,
    files,
  };
}

export async function inspectExactCreation(
  workspace: string,
  name: string,
  registry: SkillDraftApprovals,
): Promise<SkillCreationProposal | undefined> {
  const source = readProposalSource(workspace, name);
  if (source === undefined) return;
  const archive = typeof source === "string"
    ? undefined
    : await readSkillZip(source, name);
  const text = typeof source === "string" ? source : archive?.markdown;
  if (text === undefined) return;
  const proposed = parseCreationOptions(name, text);
  if (!proposed || (archive && proposed.files !== undefined)) return;
  const input = archive ? { ...proposed, files: archive.files } : proposed;
  const markdown = buildPendingSkillMarkdown(input);
  if (new TextEncoder().encode(markdown).length > maxDraftBytes) return;
  const [proposalDigest, draftDigest] = await Promise.all([
    typeof source === "string"
      ? computeSkillHash(source)
      : computeSkillBytesHash(source),
    computeSkillHash(markdown),
  ]);
  const receipt = registry.creation(workspace, name);
  if (
    receipt &&
    (receipt.proposalDigest !== proposalDigest ||
      receipt.draftDigest !== draftDigest)
  ) return;
  const directory = join(workspace, name);
  let creation: SkillCreationReceipt | undefined;
  if (existingPath(directory)) {
    if (
      !receipt ||
      readWorkspaceSkillText(workspace, directory, "SKILL.md") !== markdown
    ) return;
    creation = receipt;
  }
  return { input, source, markdown, proposalDigest, draftDigest, creation };
}
