/**
 * Shared context, selectors, and content scanning for skill tool operations.
 *
 * @module
 */

import type { ClassificationLevel } from "../../../core/types/classification.ts";
import {
  type SkillLoader,
  type SkillSource,
  splitSkillDocuments,
} from "../loader.ts";
import { enforceSkillName } from "../registry_types.ts";
import type { SkillContextTracker } from "../context.ts";
import type { SkillScanner } from "../scanner.ts";
import type { ConversationRecord } from "../../../core/conversation/conversation_types.ts";
import type { AgentProfileRevision } from "../../../core/agent_profiles.ts";

/** Scan the skill instructions and each reference document in manifest order. */
export async function scanSkillPackage(
  scanner: SkillScanner,
  markdown: string,
) {
  const main = await scanner.scan(markdown);
  if (!main.ok) return main;
  const { files } = splitSkillDocuments(markdown);
  if (!files) {
    return { ok: false, warnings: ["Invalid skill reference manifest."] };
  }
  for (const file of files) {
    const result = await scanner.scan(file.content);
    if (!result.ok) return result;
  }
  return main;
}

/** Skill type argument accepted by read_skill. */
export type SkillType = "BUNDLED" | "USER_PROVIDED";

export interface SkillHistoryRun {
  readonly kind: "delegated" | "scheduled";
  readonly id: string;
}

/** Context required by the skill tool executor. */
export interface SkillToolContext {
  /** Skill loader used to discover available skills. */
  readonly skillLoader: SkillLoader;
  /** If provided, the active skill is tracked for tool filtering and domain enforcement. */
  readonly skillContextTracker?: SkillContextTracker;
  /** If provided, classification ceiling is checked before activation. */
  readonly getSessionTaint?: () => ClassificationLevel;
  /** If provided, skill content is scanned at activation time. */
  readonly skillScanner?: SkillScanner;
  readonly getConfirmPrompt?: () => (prompt: string) => Promise<boolean>;
  readonly loadOwnerSkillHistory?: (
    run?: SkillHistoryRun,
  ) => Promise<readonly ConversationRecord[] | undefined>;
  readonly listReviewedAgentProfiles?: () => readonly AgentProfileRevision[];
}

export function skillType(source: SkillSource): SkillType {
  return source === "bundled" ? "BUNDLED" : "USER_PROVIDED";
}

export function validSkillSelector(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 &&
    enforceSkillName(value).ok;
}
