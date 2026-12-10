/**
 * Workspace skill source, creation, and revision checks.
 *
 * @module
 */

export { readWorkspaceSkillText } from "./source.ts";
export {
  inspectExactCreation,
  readProposalSource,
  sameProposalSource,
} from "./creation.ts";
export {
  readExactDraft,
  readExactRevision,
  replaceDraftIfCurrent,
} from "./revisions.ts";
