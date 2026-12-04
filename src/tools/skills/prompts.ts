/**
 * System prompt builders for skills and triggers.
 *
 * Generates the system prompt sections injected into the agent context
 * for discovered skills and TRIGGER.md awareness.
 * @module
 */

import { join } from "@std/path";
import type { Skill } from "./loader.ts";
import { sanitizePathForPrompt } from "../../core/security/path_sanitization.ts";

/** Format the skill table rows for the system prompt. */
function formatSkillTableRows(skills: readonly Skill[]): string {
  const typeLabel = (source: string): string =>
    source === "bundled" ? "BUNDLED" : "USER_PROVIDED";

  return skills.map((s) =>
    `| ${s.name} | ${s.description} | ${typeLabel(s.source)} |`
  ).join("\n");
}

/** Build a system prompt section listing discovered skills. */
export function buildSkillsSystemPrompt(skills: readonly Skill[]): string {
  if (skills.length === 0) return "";

  return `## Available Skills

Answer everyday questions directly. Use read_skill (skill_name, type) when the user requests a skill or its procedure is needed for an action.

| Skill | Description | Type |
|-------|-------------|------|
${formatSkillTableRows(skills)}`;
}

/** Build a system prompt section about TRIGGER.md awareness. */
export function buildTriggersSystemPrompt(baseDir: string): string {
  const safeBaseDir = sanitizePathForPrompt(baseDir);
  return `## Triggers (Proactive Monitoring)

Your TRIGGER.md file is at ${
    join(safeBaseDir, "TRIGGER.md")
  }. It defines what you proactively monitor and act on during periodic trigger wakeups. Use read_file to see current triggers, and edit_file/write_file to modify them. For full documentation on the TRIGGER.md format, use read_skill to load the "triggers" skill.`;
}
