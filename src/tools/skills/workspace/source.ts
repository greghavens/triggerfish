/**
 * Reads bounded skill source files and verifies which workspace they belong to.
 *
 * @module
 */

import { join } from "@std/path";
import { isRealPathWithinJail } from "../../../core/security/path_jail.ts";

export const referenceRevisionFile = "SKILL.revision.references.json";

export const maxDraftBytes = 32_768;

/** Read one regular file from an exact skill directory and enforce its size bound. */
export function readWorkspaceSkillText(
  workspace: string,
  path: string,
  filename:
    | "SKILL.md"
    | "SKILL.revision.md"
    | "SKILL.revision.description"
    | typeof referenceRevisionFile,
): string | undefined {
  const markdown = join(path, filename);
  try {
    const root = Deno.lstatSync(path);
    const file = Deno.lstatSync(markdown);
    if (
      !root.isDirectory || !file.isFile || file.size > maxDraftBytes ||
      !isRealPathWithinJail(markdown, workspace)
    ) return undefined;
    const content = Deno.readTextFileSync(markdown);
    return new TextEncoder().encode(content).length <= maxDraftBytes
      ? content
      : undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

export function existingPath(path: string): boolean {
  try {
    Deno.lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
