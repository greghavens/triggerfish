/**
 * Validates coding project names and paths.
 *
 * @module
 */

import { isAbsolute } from "@std/path";
import { validModelId } from "./model_connection_config.ts";
import { isCodingPath } from "./coding_path.ts";
export { isCodingPath } from "./coding_path.ts";

export interface CodingSessionDefaults {
  /** Maximum generations of Code workers. An unset depth permits one generation. */
  readonly subagent_depth?: number;
  /** Format supported files before committing an edit. */
  readonly format_on_edit?: boolean;
}

export interface CodingProjectConfig extends CodingSessionDefaults {
  readonly repository: string;
  readonly classification: "PUBLIC" | "INTERNAL";
  readonly instructions?: readonly string[];
  readonly model?: string;
  readonly mode?: "build" | "plan";
  readonly commands?: Readonly<Record<string, string>>;
}

/** The configured Code subagent depth: 1 when unset, 0 when invalid. */
export function codingSubagentDepth(value: unknown): number {
  if (value === undefined) return 1;
  return validDepth(value) ? value : 0;
}

function validDepth(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isCodingSessionDefaults(value: unknown): value is CodingSessionDefaults {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, setting]) =>
    (key === "subagent_depth" && validDepth(setting)) ||
    (key === "format_on_edit" && typeof setting === "boolean")
  );
}

export const codingNamePattern =/^[a-z0-9][a-z0-9_-]{0,47}$/;

export function isCodingProject(value: unknown): value is CodingProjectConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<CodingProjectConfig>;
  return typeof entry.repository === "string" && isAbsolute(entry.repository) &&
    !/[\p{Cc}\p{Cf}]/u.test(entry.repository) &&
    (entry.classification === "PUBLIC" ||
      entry.classification === "INTERNAL") &&
    (entry.model === undefined || validModelId(entry.model)) &&
    (entry.mode === undefined || entry.mode === "plan" ||
      entry.mode === "build") &&
    (entry.format_on_edit === undefined ||
      typeof entry.format_on_edit === "boolean") &&
    (entry.subagent_depth === undefined || validDepth(entry.subagent_depth)) &&
    (entry.instructions === undefined ||
      (Array.isArray(entry.instructions) && entry.instructions.length <= 12 &&
        entry.instructions.every(isCodingPath))) &&
    (entry.commands === undefined ||
      (!!entry.commands && typeof entry.commands === "object" &&
        !Array.isArray(entry.commands) &&
        Object.keys(entry.commands).length <= 32 &&
        Object.entries(entry.commands).every(([id, path]) =>
          codingNamePattern.test(id) && isCodingPath(path) &&
          /\.(?:md|json)$/.test(path)
        )));
}
