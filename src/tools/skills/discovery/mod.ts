/**
 * Skill discovery and loader contracts.
 *
 * @module
 */

export type {
  Skill,
  SkillCreationProposal,
  SkillDraft,
  SkillDraftRevision,
  SkillLoader,
  SkillLoaderOptions,
} from "./types.ts";
export {
  buildSkillFromFrontmatter,
  frontmatterPattern,
  parseFrontmatter,
  resolveSkillSourceType,
  scanSkillDirectory,
  splitSkillDocuments,
} from "./directories.ts";
